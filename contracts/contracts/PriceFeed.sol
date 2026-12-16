// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title PriceFeed
/// @notice Holds the HIP-4 mirror: which markets exist, signed mid prices, and results.
/// A signer reads Hyperliquid HIP-4 off-chain and signs three kinds of messages:
///   - MarketSpec: a market exists, with its close time and question
///   - Quote:      the HIP-4 mid price of a market at a moment
///   - Result:     how much a Yes share of a closed market is worth (0..1)
/// Anyone can carry a signed message onchain. Results wait 24 hours, and anyone can
/// challenge a result once per market; it then has to be signed and posted again.
/// The owner can only (a) replace the signer after a 2-day public notice and
/// (b) freeze prices in an emergency, which pauses trading and nothing else.
contract PriceFeed is EIP712 {
    // ---------------------------------------------------------------- constants
    uint32 public constant ONE = 1_000_000; // price scale: 1_000_000 = 1 dollar
    uint64 public constant QUOTE_MAX_AGE = 45; // seconds a quote stays valid
    uint64 public constant QUOTE_MAX_SKEW = 5; // seconds a quote may be "from the future"
    uint64 public constant CHALLENGE_WINDOW = 24 hours;
    uint64 public constant SIGNER_NOTICE = 2 days;

    bytes32 private constant QUOTE_TYPEHASH =
        keccak256("Quote(bytes32 marketId,uint32 mid,uint64 timestamp)");
    bytes32 private constant MARKET_TYPEHASH =
        keccak256("MarketSpec(bytes32 marketId,uint64 closeTime,bytes32 questionHash)");
    bytes32 private constant RESULT_TYPEHASH =
        keccak256("Result(bytes32 marketId,uint32 yesFraction,uint64 timestamp)");

    // ---------------------------------------------------------------- storage
    address public owner;
    address public signer;
    address public pendingSigner;
    uint64 public pendingSignerEta;
    bool public frozen;

    struct MarketInfo {
        uint64 closeTime;
        bool exists;
        // result state
        bool hasProposal;
        bool challengeUsed;
        bool finalized;
        uint32 yesFraction;
        uint64 proposedAt;
    }

    mapping(bytes32 => MarketInfo) public markets;

    // ---------------------------------------------------------------- events
    event MarketOpened(bytes32 indexed marketId, uint64 closeTime, string question);
    event ResultProposed(bytes32 indexed marketId, uint32 yesFraction, address by);
    event ResultChallenged(bytes32 indexed marketId, address by);
    event ResultFinalized(bytes32 indexed marketId, uint32 yesFraction);
    event SignerChangeAnnounced(address newSigner, uint64 eta);
    event SignerChanged(address oldSigner, address newSigner);
    event Frozen(bool frozen);
    event OwnershipTransferred(address oldOwner, address newOwner);

    // ---------------------------------------------------------------- errors
    error NotOwner();
    error BadSignature();
    error QuoteExpired();
    error QuoteFromFuture();
    error PricesFrozen();
    error UnknownMarket();
    error MarketExists();
    error BadCloseTime();
    error MarketNotClosed();
    error AlreadyFinal();
    error NoProposal();
    error ProposalPending();
    error WindowOpen();
    error WindowClosed();
    error ChallengeUsed();
    error BadFraction();
    error NoPendingSigner();
    error NoticeNotOver();
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address _owner, address _signer) EIP712("Sibilla", "1") {
        if (_owner == address(0) || _signer == address(0)) revert ZeroAddress();
        owner = _owner;
        signer = _signer;
        emit OwnershipTransferred(address(0), _owner);
        emit SignerChanged(address(0), _signer);
    }

    // ================================================================ markets

    /// @notice Open a market that the signer has approved. Anyone can submit it.
    function openMarket(bytes32 marketId, uint64 closeTime, string calldata question, bytes calldata sig)
        external
    {
        MarketInfo storage m = markets[marketId];
        if (m.exists) revert MarketExists();
        if (closeTime <= block.timestamp) revert BadCloseTime();
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(MARKET_TYPEHASH, marketId, closeTime, keccak256(bytes(question))))
        );
        if (ECDSA.recover(digest, sig) != signer) revert BadSignature();
        m.exists = true;
        m.closeTime = closeTime;
        emit MarketOpened(marketId, closeTime, question);
    }

    function closeTimeOf(bytes32 marketId) external view returns (uint64) {
        MarketInfo storage m = markets[marketId];
        if (!m.exists) revert UnknownMarket();
        return m.closeTime;
    }

    // ================================================================ quotes

    /// @notice Check a signed quote and return its mid price. Reverts if stale, frozen or forged.
    function verifyQuote(bytes32 marketId, uint32 mid, uint64 timestamp, bytes calldata sig)
        external
        view
        returns (uint32)
    {
        if (frozen) revert PricesFrozen();
        if (!markets[marketId].exists) revert UnknownMarket();
        if (timestamp > block.timestamp + QUOTE_MAX_SKEW) revert QuoteFromFuture();
        if (block.timestamp > timestamp + QUOTE_MAX_AGE) revert QuoteExpired();
        if (mid == 0 || mid >= ONE) revert BadFraction();
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(QUOTE_TYPEHASH, marketId, mid, timestamp)));
        if (ECDSA.recover(digest, sig) != signer) revert BadSignature();
        return mid;
    }

    // ================================================================ results

    /// @notice Post the signed result of a closed market. Final after 24 hours unless challenged.
    function proposeResult(bytes32 marketId, uint32 yesFraction, uint64 timestamp, bytes calldata sig) external {
        MarketInfo storage m = markets[marketId];
        if (!m.exists) revert UnknownMarket();
        if (m.finalized) revert AlreadyFinal();
        if (block.timestamp < m.closeTime) revert MarketNotClosed();
        if (m.hasProposal) revert ProposalPending();
        if (yesFraction > ONE) revert BadFraction();
        bytes32 digest =
            _hashTypedDataV4(keccak256(abi.encode(RESULT_TYPEHASH, marketId, yesFraction, timestamp)));
        if (ECDSA.recover(digest, sig) != signer) revert BadSignature();
        m.hasProposal = true;
        m.yesFraction = yesFraction;
        m.proposedAt = uint64(block.timestamp);
        emit ResultProposed(marketId, yesFraction, msg.sender);
    }

    /// @notice Anyone can challenge a proposed result once per market, inside its 24-hour window.
    function challengeResult(bytes32 marketId) external {
        MarketInfo storage m = markets[marketId];
        if (!m.hasProposal) revert NoProposal();
        if (m.challengeUsed) revert ChallengeUsed();
        if (block.timestamp >= m.proposedAt + CHALLENGE_WINDOW) revert WindowClosed();
        m.challengeUsed = true;
        m.hasProposal = false;
        m.yesFraction = 0;
        m.proposedAt = 0;
        emit ResultChallenged(marketId, msg.sender);
    }

    /// @notice Make a result final once its window has passed. Anyone can call.
    function finalizeResult(bytes32 marketId) external {
        MarketInfo storage m = markets[marketId];
        if (m.finalized) revert AlreadyFinal();
        if (!m.hasProposal) revert NoProposal();
        if (block.timestamp < m.proposedAt + CHALLENGE_WINDOW) revert WindowOpen();
        m.finalized = true;
        emit ResultFinalized(marketId, m.yesFraction);
    }

    function resultOf(bytes32 marketId) external view returns (bool finalized, uint32 yesFraction) {
        MarketInfo storage m = markets[marketId];
        return (m.finalized, m.yesFraction);
    }

    // ================================================================ owner

    function announceSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert ZeroAddress();
        pendingSigner = newSigner;
        pendingSignerEta = uint64(block.timestamp) + SIGNER_NOTICE;
        emit SignerChangeAnnounced(newSigner, pendingSignerEta);
    }

    /// @notice After the 2-day notice anyone can apply the announced signer.
    function applySigner() external {
        if (pendingSigner == address(0)) revert NoPendingSigner();
        if (block.timestamp < pendingSignerEta) revert NoticeNotOver();
        emit SignerChanged(signer, pendingSigner);
        signer = pendingSigner;
        pendingSigner = address(0);
        pendingSignerEta = 0;
    }

    function setFrozen(bool _frozen) external onlyOwner {
        frozen = _frozen;
        emit Frozen(_frozen);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }
}
