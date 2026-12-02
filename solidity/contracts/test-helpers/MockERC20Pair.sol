// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Minimal ERC20 fixture for issue #918 tests (LiquidityPool first-depositor hardening).
contract MockERC20Pair {
	string public name;
	string public symbol;
	uint8 public constant decimals = 18;
	uint256 public totalSupply;

	mapping(address => uint256) public balanceOf;
	mapping(address => mapping(address => uint256)) public allowance;

	event Transfer(address indexed from, address indexed to, uint256 value);
	event Approval(address indexed owner, address indexed spender, uint256 value);

	constructor(string memory _name, string memory _symbol) {
		name = _name;
		symbol = _symbol;
	}

	function mint(address to, uint256 amount) external {
		balanceOf[to] += amount;
		totalSupply += amount;
		emit Transfer(address(0), to, amount);
	}

	function approve(address spender, uint256 amount) external returns (bool) {
		allowance[msg.sender][spender] = amount;
		emit Approval(msg.sender, spender, amount);
		return true;
	}

	function transfer(address to, uint256 amount) external returns (bool) {
		require(balanceOf[msg.sender] >= amount, "insufficient");
		unchecked {
			balanceOf[msg.sender] -= amount;
			balanceOf[to] += amount;
		}
		emit Transfer(msg.sender, to, amount);
		return true;
	}

	function transferFrom(address from, address to, uint256 amount) external returns (bool) {
		uint256 allowed = allowance[from][msg.sender];
		require(allowed >= amount, "allowance");
		if (allowed != type(uint256).max) {
			allowance[from][msg.sender] = allowed - amount;
		}
		require(balanceOf[from] >= amount, "insufficient");
		unchecked {
			balanceOf[from] -= amount;
			balanceOf[to] += amount;
		}
		emit Transfer(from, to, amount);
		return true;
	}
}
