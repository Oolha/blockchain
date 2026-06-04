import { BN } from "@coral-xyz/anchor";
import { SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  activeEntryPda,
  operatorNoncePda,
  setupBuyTicketFixture,
  settlementReceiptPda,
  settlementSeed,
  ticketPda,
} from "../helpers/buy-ticket-fixture";
import { buyTicketViaProof } from "../helpers/operator-proof";

describe("operator proof replay after settlement", () => {
  it("blocks reuse of a settled proof's nonce but allows fresh re-entry", async () => {
    const fx = await setupBuyTicketFixture();
    const nonce = Buffer.alloc(16, 7);

    await buyTicketViaProof(fx, { insured: true, nonce });

    const ticket = ticketPda(fx.program.programId, fx.instancePda, fx.user.publicKey);
    const active = activeEntryPda(fx.program.programId, fx.instancePda, fx.user.publicKey);
    const marker = operatorNoncePda(fx.program.programId, fx.user.publicKey, nonce);
    expect(fx.client.getAccount(marker)).not.toBeNull();

    await fx.program.methods
      .topupGlobalLiquidity({ mint: fx.mints[0].publicKey, amount: new BN(1_000) } as any)
      .accounts({
        masterWallet: fx.masterWallet.publicKey,
        factoryState: fx.factoryStatePda,
        mint: fx.mints[0].publicKey,
        masterTokenAccount: fx.masterTokenAccounts[0],
        globalLiquidityVault: fx.globalLiquidityVaults[0],
        liquidityAuthority: fx.liquidityAuthorityPda,
        tokenProgram: TOKEN_PROGRAM_ID,
      } as any)
      .signers([fx.masterWallet])
      .rpc();

    const settlementId = settlementSeed(21);
    await fx.program.methods
      .settleRefund({
        settlementId,
        instanceId: fx.instanceId,
        ticketId: new BN(0),
        beneficiary: fx.user.publicKey,
        refundMint: fx.mints[0].publicKey,
        amount: new BN(fx.ticketPrice),
        resolutionKind: { timeout: {} },
        payloadHash: settlementId,
      } as any)
      .accounts({
        operator: fx.operator.publicKey,
        factoryState: fx.factoryStatePda,
        instance: fx.instancePda,
        ticketRecord: ticket,
        activeEntry: active,
        settlementReceipt: settlementReceiptPda(fx.program.programId, 21),
        refundMint: fx.mints[0].publicKey,
        globalLiquidityVault: fx.globalLiquidityVaults[0],
        beneficiaryTokenAccount: fx.userTokenAccounts[0],
        liquidityAuthority: fx.liquidityAuthorityPda,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      } as any)
      .signers([fx.operator])
      .rpc();

    expect(fx.client.getAccount(ticket)).toBeNull();
    expect(fx.client.getAccount(active)).toBeNull();
    expect(fx.client.getAccount(marker)).not.toBeNull();

    await expect(
      buyTicketViaProof(fx, { insured: true, nonce })
    ).rejects.toThrow();

    await buyTicketViaProof(fx, { insured: false });
    expect(fx.client.getAccount(ticket)).not.toBeNull();
  });
});
