// Original Solidity project used by the tests and the demo. `width` adds feature modules, each
// with an interface, an implementation, a factory that embeds it and a consumer.
export function fixture(width = 3) {
	const head = '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\n\n'
	const files = {
		'lib/Ray.sol': `${head}/// Fixed point value with 18 decimals.
type Ray is uint256;

error RayOverflow(uint256 value);

using {plus as +, minus as -, RayLib.raw} for Ray global;

function plus(Ray a, Ray b) pure returns (Ray) {
	return Ray.wrap(Ray.unwrap(a) + Ray.unwrap(b));
}

function minus(Ray a, Ray b) pure returns (Ray) {
	return Ray.wrap(Ray.unwrap(a) - Ray.unwrap(b));
}

library RayLib {
	uint256 internal constant ONE = 1e18;

	function raw(Ray a) internal pure returns (uint256) {
		return Ray.unwrap(a);
	}

	function scale(Ray a, uint256 amount) internal pure returns (uint256) {
		return (Ray.unwrap(a) * amount) / ONE;
	}

	function checked(uint256 value) internal pure returns (Ray) {
		if (value > type(uint128).max) revert RayOverflow(value);
		return Ray.wrap(value);
	}
}
`,
		'lib/Words.sol': `${head}library Words {
	/// @dev Left pads with zero bytes.
	function pack(address who, uint96 tag) internal pure returns (bytes32 out) {
		/// @solidity memory-safe-assembly
		assembly {
			out := or(shl(96, who), tag)
		}
	}

	function owner(bytes32 word) internal pure returns (address) {
		return address(uint160(uint256(word) >> 96));
	}

	function join(string memory a, string memory b) internal pure returns (string memory) {
		return string.concat(a, unicode" · ", b);
	}
}
`,
		'lib/Ledger.sol': `${head}/// Linked library: callers hold a placeholder until deployment.
library Ledger {
	struct Book {
		mapping(address => uint256) balance;
		uint256 total;
	}

	event Moved(address indexed who, int256 delta);

	function credit(Book storage book, address who, uint256 amount) external {
		book.balance[who] += amount;
		book.total += amount;
		emit Moved(who, int256(amount));
	}

	function debit(Book storage book, address who, uint256 amount) external {
		book.balance[who] -= amount;
		book.total -= amount;
		emit Moved(who, -int256(amount));
	}
}
`,
		'base/Owned.sol': `${head}abstract contract Owned {
	error NotOwner(address caller);

	address public immutable owner;
	uint256 internal nonce;

	modifier onlyOwner() {
		if (msg.sender != owner) revert NotOwner(msg.sender);
		_;
	}

	constructor(address initial) {
		owner = initial;
	}

	function _touch() internal virtual returns (uint256) {
		return ++nonce;
	}
}
`,
		'base/Guarded.sol': `${head}import {Owned} from "./Owned.sol";
import {Words as W} from "../lib/Words.sol";

abstract contract Guarded is Owned {
	using W for bytes32;

	bytes32 private slot;

	/// @notice Runs once at a time.
	modifier guarded() {
		require(slot.owner() == address(0), "busy");
		slot = W.pack(msg.sender, uint96(nonce));
		_;
		slot = 0;
	}

	function _touch() internal virtual override returns (uint256) {
		return super._touch() + 1;
	}
}
`,
	}
	for (let i = 0; i < width; i++) {
		files[`modules/IVault${i}.sol`] = `${head}import {Ray} from "../lib/Ray.sol";

/// @title Vault ${i}
interface IVault${i} {
	event Deposit(address indexed who, uint256 amount);

	/// @notice Deposits for the caller.
	/// @param amount Units to deposit.
	function deposit(uint256 amount) external returns (uint256 shares);

	function price() external view returns (Ray);
}
`
		files[`modules/Vault${i}.sol`] = `${head}import {Guarded, Owned} from "../base/Guarded.sol";
import {IVault${i}} from "./IVault${i}.sol";
import "../lib/Ledger.sol" as Books;
import {Ray, RayLib} from "../lib/Ray.sol";

contract Vault${i} is IVault${i}, Guarded {
	using RayLib for Ray;

	Books.Ledger.Book private book;
	uint256 public constant FEE = ${i + 3};
	Ray internal rate = Ray.wrap(1e18);

	constructor(address initial) Owned(initial) {}

	/// @inheritdoc IVault${i}
	function deposit(uint256 amount) external guarded returns (uint256 shares) {
		_touch();
		shares = rate.scale(amount - FEE);
		Books.Ledger.credit(book, msg.sender, shares);
		emit Deposit(msg.sender, amount);
	}

	function price() public view returns (Ray) {
		return rate + Ray.wrap(FEE);
	}

	function bump(uint256 by) external onlyOwner {
		rate = rate + RayLib.checked(by);
	}
}
`
		files[`modules/Factory${i}.sol`] = `${head}import {Vault${i}} from "./Vault${i}.sol";

contract Factory${i} {
	Vault${i} public last;

	function make(bytes32 salt) external returns (address) {
		last = new Vault${i}{salt: salt}(msg.sender);
		return address(last);
	}

	function codeHash() external pure returns (bytes32) {
		return keccak256(type(Vault${i}).creationCode);
	}
}
`
		files[`modules/Reader${i}.sol`] = `${head}import {IVault${i}} from "./IVault${i}.sol";
import {Ray} from "../lib/Ray.sol";
import {Words} from "../lib/Words.sol";

contract Reader${i} {
	string public label = "reader ${i}";

	function read(IVault${i} vault) external view returns (uint256 sum) {
		uint256 unusedLocal;
		for (uint256 i = 0; i < ${i + 2}; i++) {
			sum += (vault.price() - Ray.wrap(1)).raw();
		}
	}

	function title(string memory name) external view returns (string memory) {
		return Words.join(label, name);
	}

	function id() external pure returns (bytes4) {
		return type(IVault${i}).interfaceId ^ IVault${i}.deposit.selector;
	}
}
`
	}
	return files
}
