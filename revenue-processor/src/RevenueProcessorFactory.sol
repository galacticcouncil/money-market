// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {RevenueProcessor} from "./RevenueProcessor.sol";

/// Forwards every call to the implementation its factory names, so one change at the factory
/// upgrades every processor.
contract RevenueProcessorProxy {
    RevenueProcessorFactory internal immutable factory;

    constructor() {
        factory = RevenueProcessorFactory(msg.sender);
    }

    fallback() external {
        address implementation = factory.implementation();
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), implementation, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

/// Creates revenue processors at predictable addresses, owns them, and names the implementation
/// they all run.
contract RevenueProcessorFactory {
    address public owner;
    address public pendingOwner;
    address public implementation;
    address[] public processors;

    event ProcessorCreated(address indexed processor, bytes32 indexed salt);
    event ImplementationChanged(address indexed implementation);
    event OwnershipTransferStarted(address indexed owner, address indexed pendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "caller is not the owner");
        _;
    }

    constructor(address owner_, address implementation_) {
        require(owner_ != address(0), "owner is the zero address");
        owner = owner_;
        _setImplementation(implementation_);
    }

    function create(bytes32 salt, RevenueProcessor.Action[] calldata defaults)
        external
        onlyOwner
        returns (address processor)
    {
        processor = address(new RevenueProcessorProxy{salt: salt}());
        RevenueProcessor(processor).initialize(defaults);
        processors.push(processor);
        emit ProcessorCreated(processor, salt);
    }

    /// The address `create` gives a processor for `salt`.
    function predict(bytes32 salt) external view returns (address) {
        bytes32 codeHash = keccak256(type(RevenueProcessorProxy).creationCode);
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, codeHash)))));
    }

    function processorsCount() external view returns (uint256) {
        return processors.length;
    }

    function setImplementation(address implementation_) external onlyOwner {
        _setImplementation(implementation_);
    }

    /// The new owner has to accept, so a mistyped address cannot take the processors with it.
    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "caller is not the pending owner");
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function _setImplementation(address implementation_) internal {
        require(implementation_.code.length != 0, "implementation has no code");
        implementation = implementation_;
        emit ImplementationChanged(implementation_);
    }
}
