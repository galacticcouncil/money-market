// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {Venues, IHollar, IBil, IAavePool, ILooperFactory, IRewards, ISynthetic} from "../src/Types.sol";

library Hydration {
    address internal constant TREASURY = 0x6d6f646C70792f74727372790000000000000000;
    address internal constant ADMIN = 0xAa7e0000000000000000000000000000000Aa7e0;

    function mainnet() internal pure returns (Venues memory) {
        return Venues({
            hollar: IHollar(0x531a654d1696ED52e7275A8cede955E82620f99a),
            bil: IBil(0x6a21891Db0940491603f3ccA0a9f4DBA4c6E810C),
            bilPool: IAavePool(0x69310FdA58c819aD82df7d2Cb61841C853337a53),
            bilUnderlying: address(uint160(0x100000226)),
            bilReceipt: 0x8184E2F7c477d165772c21f7A2DBBb61A76E7Fc4,
            factory: ILooperFactory(0xc9Efdc68F8a107A27aB4ac614Eb3c5eD25B95522),
            rewards: IRewards(0x7472a3D0891Df2401D981A5954d07E364f05060F),
            synthetic: ISynthetic(0xB94025F14fdc01f8E3b0C34311BcBAe0fEBd1a4a)
        });
    }
}
