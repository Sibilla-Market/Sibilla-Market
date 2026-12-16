// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {PriceFeed} from "./PriceFeed.sol";

/// @title Exchange
/// @notice Yes/No markets that mirror HIP-4 outcomes, traded against one vault.
///
/// Rules of the house
///  - One Yes and one No make a dollar: every share pair is backed by 1 unit of the stablecoin.
///  - When you buy at price p you pay p, the vault adds (1 - p), and the full dollar is locked.
///  - Prices come from signed HIP-4 mids: buy at mid + 1 cent, sell at mid - 1 cent.
///  - Each trade pays a 2% fee: 1% stays in the vault, 1% goes to the team.
///  - The vault's net position in any one market is capped at a tenth of its size.
///  - Parlays chain 2 to 5 outcomes; the vault locks the difference to the payout.
///
/// The exchange has no admin. The vault manager can only add or take out the vault's
/// free liquidity and claim team fees; money locked behind traders' shares cannot be touched.
contract Exchange is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ---------------------------------------------------------------- constants
    uint256 public constant ONE = 1_000_000;
    uint256 public constant HALF_SPREAD = 10_000; // 1 cent
    uint256 public constant MIN_PRICE = 10_000; // 1 cent
    uint256 public constant MAX_PRICE = 990_000; // 99 cents
    uint256 public constant FEE_BPS = 200; // 2% per trade
    uint256 public constant BPS = 10_000;
    uint256 public constant EXPOSURE_DIVISOR = 10; // one market <= 1/10 of the vault
    uint256 public constant MAX_LEGS = 5;
    uint256 public constant MIN_LEGS = 2;

    IERC20 public immutable usd;
    PriceFeed public immutable feed;

    // ---------------------------------------------------------------- vault
    address public vaultManager;
    address public pendingVaultManager;
    uint256 public vaultFree; // liquidity the vault can use for new trades
    uint256 public vaultAtRisk; // face value of vault positions + vault money locked in parlays
    uint256 public teamAccrued; // team half of the fee, claimable by the vault manager

    // ---------------------------------------------------------------- markets
    struct Book {
        uint256 locked; // stablecoin locked behind this market's share pairs
        uint256 vaultYes;
        uint256 vaultNo;
        bool vaultSettled;
    }

    mapping(bytes32 => Book) public books;
    mapping(bytes32 => mapping(address => uint256)) public yesOf;
    mapping(bytes32 => mapping(address => uint256)) public noOf;

    // ---------------------------------------------------------------- parlays
    struct Parlay {
        address owner;
        uint8 legs;
        uint8 sides; // bit i set = leg i is No
        bool settled;
        uint256 stake;
        uint256 payout;
        bytes32[5] markets;
    }

    Parlay[] internal _parlays;
    uint256 public parlayLocked;

    // ---------------------------------------------------------------- events
    event Trade(
        bytes32 indexed marketId,
        address indexed trader,
        bool yes,
        bool buy,
        uint256 shares,
        uint256 price,
        uint256 amount,
        uint256 fee
    );
    event Redeemed(bytes32 indexed marketId, address indexed account, uint256 payout);
    event VaultSettled(bytes32 indexed marketId, uint256 payout);
    event VaultDeposit(address indexed from, uint256 amount);
    event VaultWithdraw(address indexed to, uint256 amount);
    event TeamFeesClaimed(address indexed to, uint256 amount);
    event VaultManagerChanged(address oldManager, address newManager);
    event ParlayOpened(
        uint256 indexed id, address indexed owner, bytes32[] markets, uint8 sides, uint256 stake, uint256 payout
    );
    event ParlaySettled(uint256 indexed id, address indexed owner, uint256 paid, uint256 toVault);

    // ---------------------------------------------------------------- errors
    error NotVaultManager();
    error MarketClosed();
    error PriceOutOfRange();
    error Slippage();
    error ZeroAmount();
    error VaultTooSmall();
    error ExposureCap();
    error NotFinal();
    error NothingToRedeem();
    error AlreadySettled();
    error BadLegs();
    error DuplicateLeg();
    error NoEdge();
    error ZeroAddress();
    error InsufficientShares();

    modifier onlyVaultManager() {
        if (msg.sender != vaultManager) revert NotVaultManager();
        _;
    }

    constructor(IERC20 _usd, PriceFeed _feed, address _vaultManager) {
        if (address(_usd) == address(0) || address(_feed) == address(0) || _vaultManager == address(0)) {
            revert ZeroAddress();
        }
        usd = _usd;
        feed = _feed;
        vaultManager = _vaultManager;
        emit VaultManagerChanged(address(0), _vaultManager);
    }

    // ================================================================ trading

    struct SignedQuote {
        uint32 mid; // HIP-4 Yes mid, 1e6 = $1
        uint64 timestamp;
        bytes sig;
    }

    /// @notice Buy Yes or No shares from the vault.
    /// @param maxPrice highest price per share you accept (1e6 = $1)
    function buy(bytes32 marketId, bool yes, uint256 shares, uint256 maxPrice, SignedQuote calldata q)
        external
        nonReentrant
    {
        if (shares == 0) revert ZeroAmount();
        _requireOpen(marketId);
        uint256 mid = feed.verifyQuote(marketId, q.mid, q.timestamp, q.sig);
        uint256 sideMid = yes ? mid : ONE - mid;
        uint256 price = sideMid + HALF_SPREAD;
        if (price > MAX_PRICE || price < MIN_PRICE) revert PriceOutOfRange();
        if (price > maxPrice) revert Slippage();

        uint256 userCost = _mulUp(shares, price);
        uint256 vaultCost = shares - userCost;
        if (vaultCost > vaultFree) revert VaultTooSmall();
        uint256 fee = _feeOf(userCost);

        usd.safeTransferFrom(msg.sender, address(this), userCost + fee);

        Book storage b = books[marketId];
        uint256 oldNet = b.vaultYes + b.vaultNo;

        vaultFree -= vaultCost;
        _takeFee(fee);
        b.locked += shares;
        if (yes) {
            yesOf[marketId][msg.sender] += shares;
            b.vaultNo += shares;
        } else {
            noOf[marketId][msg.sender] += shares;
            b.vaultYes += shares;
        }
        _mergeAndCheck(b, oldNet);

        emit Trade(marketId, msg.sender, yes, true, shares, price, userCost, fee);
    }

    /// @notice Sell Yes or No shares back to the vault before the market closes.
    /// @param minPrice lowest price per share you accept (1e6 = $1)
    function sell(bytes32 marketId, bool yes, uint256 shares, uint256 minPrice, SignedQuote calldata q)
        external
        nonReentrant
    {
        if (shares == 0) revert ZeroAmount();
        _requireOpen(marketId);
        uint256 mid = feed.verifyQuote(marketId, q.mid, q.timestamp, q.sig);
        uint256 sideMid = yes ? mid : ONE - mid;
        if (sideMid < MIN_PRICE + HALF_SPREAD) revert PriceOutOfRange();
        uint256 price = sideMid - HALF_SPREAD;
        if (price > MAX_PRICE) revert PriceOutOfRange();
        if (price < minPrice) revert Slippage();

        if (yes) {
            if (yesOf[marketId][msg.sender] < shares) revert InsufficientShares();
        } else {
            if (noOf[marketId][msg.sender] < shares) revert InsufficientShares();
        }

        uint256 proceeds = (shares * price) / ONE; // rounds down, in the vault's favour
        if (proceeds == 0) revert ZeroAmount();
        uint256 fee = _feeOf(proceeds);
        if (proceeds > vaultFree) revert VaultTooSmall();

        Book storage b = books[marketId];
        uint256 oldNet = b.vaultYes + b.vaultNo;

        vaultFree -= proceeds;
        _takeFee(fee);
        if (yes) {
            yesOf[marketId][msg.sender] -= shares;
            b.vaultYes += shares;
        } else {
            noOf[marketId][msg.sender] -= shares;
            b.vaultNo += shares;
        }
        _mergeAndCheck(b, oldNet);

        usd.safeTransfer(msg.sender, proceeds - fee);
        emit Trade(marketId, msg.sender, yes, false, shares, price, proceeds, fee);
    }

    // ================================================================ settlement

    /// @notice Redeem your shares once the market's result is final.
    function redeem(bytes32 marketId) external nonReentrant {
        uint256 f = _finalFraction(marketId);
        uint256 y = yesOf[marketId][msg.sender];
        uint256 n = noOf[marketId][msg.sender];
        if (y == 0 && n == 0) revert NothingToRedeem();
        yesOf[marketId][msg.sender] = 0;
        noOf[marketId][msg.sender] = 0;
        uint256 payout = (y * f) / ONE + (n * (ONE - f)) / ONE;
        books[marketId].locked -= payout;
        if (payout > 0) usd.safeTransfer(msg.sender, payout);
        emit Redeemed(marketId, msg.sender, payout);
    }

    /// @notice Move the vault's winnings from a final market back into free liquidity. Anyone can call.
    function settleVault(bytes32 marketId) external nonReentrant {
        uint256 f = _finalFraction(marketId);
        Book storage b = books[marketId];
        if (b.vaultSettled) revert AlreadySettled();
        b.vaultSettled = true;
        uint256 payout = (b.vaultYes * f) / ONE + (b.vaultNo * (ONE - f)) / ONE;
        vaultAtRisk -= b.vaultYes + b.vaultNo;
        b.vaultYes = 0;
        b.vaultNo = 0;
        b.locked -= payout;
        vaultFree += payout;
        emit VaultSettled(marketId, payout);
    }

    // ================================================================ parlays

    /// @notice Chain 2 to 5 outcomes. Wins only if every leg wins; pays stake / (p1 * p2 * ...).
    /// @param sides bit i set means leg i is No
    function buyParlay(
        bytes32[] calldata marketIds,
        uint8 sides,
        uint256 stake,
        uint256 minPayout,
        SignedQuote[] calldata quotes
    ) external nonReentrant returns (uint256 id) {
        uint256 legs = marketIds.length;
        if (legs < MIN_LEGS || legs > MAX_LEGS || quotes.length != legs) revert BadLegs();
        if (stake == 0) revert ZeroAmount();

        uint256 combined = ONE;
        for (uint256 i = 0; i < legs; i++) {
            for (uint256 j = 0; j < i; j++) {
                if (marketIds[i] == marketIds[j]) revert DuplicateLeg();
            }
            _requireOpen(marketIds[i]);
            uint256 mid = feed.verifyQuote(marketIds[i], quotes[i].mid, quotes[i].timestamp, quotes[i].sig);
            bool isNo = (sides >> i) & 1 == 1;
            uint256 price = (isNo ? ONE - mid : mid) + HALF_SPREAD;
            if (price > MAX_PRICE || price < MIN_PRICE) revert PriceOutOfRange();
            combined = _mulUp(combined, price); // rounds up, in the vault's favour
        }

        uint256 payout = (stake * ONE) / combined;
        if (payout < minPayout) revert Slippage();
        if (payout <= stake) revert NoEdge();
        uint256 vaultPart = payout - stake;
        if (vaultPart > vaultFree) revert VaultTooSmall();
        if (vaultPart * EXPOSURE_DIVISOR > vaultFree + vaultAtRisk) revert ExposureCap();

        uint256 fee = _feeOf(stake);
        usd.safeTransferFrom(msg.sender, address(this), stake + fee);

        vaultFree -= vaultPart;
        vaultAtRisk += vaultPart;
        _takeFee(fee);
        parlayLocked += payout;

        id = _parlays.length;
        Parlay storage p = _parlays.push();
        p.owner = msg.sender;
        p.legs = uint8(legs);
        p.sides = sides & uint8((1 << legs) - 1);
        p.stake = stake;
        p.payout = payout;
        for (uint256 i = 0; i < legs; i++) {
            p.markets[i] = marketIds[i];
        }
        emit ParlayOpened(id, msg.sender, marketIds, p.sides, stake, payout);
    }

    /// @notice Pay out a parlay once every leg is final. Anyone can call; money goes to its owner.
    function settleParlay(uint256 id) external nonReentrant {
        Parlay storage p = _parlays[id];
        if (p.settled) revert AlreadySettled();
        uint256 value = p.payout;
        for (uint256 i = 0; i < p.legs; i++) {
            uint256 f = _finalFraction(p.markets[i]);
            bool isNo = (p.sides >> i) & 1 == 1;
            value = (value * (isNo ? ONE - f : f)) / ONE;
        }
        p.settled = true;
        uint256 toVault = p.payout - value;
        parlayLocked -= p.payout;
        vaultAtRisk -= p.payout - p.stake;
        vaultFree += toVault;
        if (value > 0) usd.safeTransfer(p.owner, value);
        emit ParlaySettled(id, p.owner, value, toVault);
    }

    function parlayCount() external view returns (uint256) {
        return _parlays.length;
    }

    function getParlay(uint256 id) external view returns (Parlay memory) {
        return _parlays[id];
    }

    // ================================================================ vault

    /// @notice Add money to the vault's free liquidity. Anyone can top it up.
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        usd.safeTransferFrom(msg.sender, address(this), amount);
        vaultFree += amount;
        emit VaultDeposit(msg.sender, amount);
    }

    /// @notice Take out free liquidity. Money locked behind traders' shares is never touched.
    function withdraw(uint256 amount, address to) external nonReentrant onlyVaultManager {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (amount > vaultFree) revert VaultTooSmall();
        vaultFree -= amount;
        usd.safeTransfer(to, amount);
        emit VaultWithdraw(to, amount);
    }

    function claimTeamFees(address to) external nonReentrant onlyVaultManager {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = teamAccrued;
        if (amount == 0) revert ZeroAmount();
        teamAccrued = 0;
        usd.safeTransfer(to, amount);
        emit TeamFeesClaimed(to, amount);
    }

    function proposeVaultManager(address next) external onlyVaultManager {
        pendingVaultManager = next;
    }

    function acceptVaultManager() external {
        if (msg.sender != pendingVaultManager) revert NotVaultManager();
        emit VaultManagerChanged(vaultManager, msg.sender);
        vaultManager = msg.sender;
        pendingVaultManager = address(0);
    }

    // ================================================================ views

    /// @notice Largest net position (in shares) the vault may hold in one market right now.
    function maxExposure() public view returns (uint256) {
        return (vaultFree + vaultAtRisk) / EXPOSURE_DIVISOR;
    }

    // ================================================================ internals

    function _requireOpen(bytes32 marketId) internal view {
        if (block.timestamp >= feed.closeTimeOf(marketId)) revert MarketClosed();
    }

    function _finalFraction(bytes32 marketId) internal view returns (uint256) {
        (bool finalized, uint32 f) = feed.resultOf(marketId);
        if (!finalized) revert NotFinal();
        return f;
    }

    /// @dev Turn matching vault Yes+No pairs back into free money, then enforce the exposure cap.
    function _mergeAndCheck(Book storage b, uint256 oldNet) internal {
        uint256 m = b.vaultYes < b.vaultNo ? b.vaultYes : b.vaultNo;
        if (m > 0) {
            b.vaultYes -= m;
            b.vaultNo -= m;
            b.locked -= m;
            vaultFree += m;
        }
        uint256 newNet = b.vaultYes + b.vaultNo;
        vaultAtRisk = vaultAtRisk - oldNet + newNet;
        if (newNet > oldNet && newNet * EXPOSURE_DIVISOR > vaultFree + vaultAtRisk) revert ExposureCap();
    }

    function _takeFee(uint256 fee) internal {
        uint256 vaultHalf = fee / 2;
        vaultFree += vaultHalf;
        teamAccrued += fee - vaultHalf;
    }

    function _feeOf(uint256 amount) internal pure returns (uint256) {
        return (amount * FEE_BPS + BPS - 1) / BPS;
    }

    function _mulUp(uint256 a, uint256 price) internal pure returns (uint256) {
        return (a * price + ONE - 1) / ONE;
    }
}
