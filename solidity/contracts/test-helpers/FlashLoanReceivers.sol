// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IFL {
	function flashLoan(uint256 amount, bytes calldata data) external;
}
interface IERC20T {
	function transfer(address to, uint256 amount) external returns (bool);
}

contract TestReceiver {
	address public pool;
	constructor(address p){ pool = p; }
	function execute(uint256 amount) external {
		IFL(pool).flashLoan(amount, "");
	}
	function onFlashLoan(address token, uint256 amount, uint256 fee, bytes calldata) external {
		IERC20T(token).transfer(pool, amount + fee);
	}
}

contract DeadbeatReceiver {
	address public pool;
	constructor(address p){ pool = p; }
	function execute(uint256 amount) external {
		IFL(pool).flashLoan(amount, "");
	}
	function onFlashLoan(address, uint256, uint256, bytes calldata) external {
		// keeps the funds — pool must revert
	}
}
