import {
  setupBuyTicketFixture,
  tokenAmount,
} from "../helpers/buy-ticket-fixture";
import {
  buildBuyTicketIx,
  encodeOperatorPayload,
  nowTs,
  sendBuyTicket,
  validEd25519Ix,
} from "../helpers/operator-proof";

describe("buy_ticket (single-signer via Ed25519 operator proof)", () => {
  it("paid entry: single signer, splits principal and fee", async () => {
    const fx = await setupBuyTicketFixture();
    const total = fx.ticketPrice + fx.entryFee;

    const userBefore = await tokenAmount(fx.client, fx.userTokenAccounts[0]);
    const treasuryBefore = await tokenAmount(fx.client, fx.treasuryVaultPda);
    const devBefore = await tokenAmount(fx.client, fx.devTokenAccounts[0]);
    const instanceBefore = await fx.program.account.gameInstance.fetch(fx.instancePda);

    const payload = encodeOperatorPayload({
      user: fx.user.publicKey,
      instanceId: fx.instanceId,
      entryMode: 0,
      insured: false,
      entryMint: fx.mints[0].publicKey,
      entryTotalAmount: total,
      insurancePremiumAmount: 0,
      expiresAt: nowTs(fx) + 60,
    });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    const buyIx = await buildBuyTicketIx(fx, {
      entryMint: fx.mints[0].publicKey,
      insured: false,
      entryTotalAmount: total,
      insurancePremiumAmount: 0,
    });

    await sendBuyTicket(fx, edIx, buyIx);

    expect(await tokenAmount(fx.client, fx.userTokenAccounts[0])).toBe(
      userBefore - BigInt(total)
    );
    expect(await tokenAmount(fx.client, fx.treasuryVaultPda)).toBe(
      treasuryBefore + BigInt(fx.ticketPrice)
    );
    expect(await tokenAmount(fx.client, fx.devTokenAccounts[0])).toBe(
      devBefore + BigInt(fx.entryFee)
    );

    const ticket = await fx.program.account.ticketRecord.fetch(fx.ticketRecordPda);
    expect(ticket.owner.toBase58()).toBe(fx.user.publicKey.toBase58());
    expect(ticket.paidBy.toBase58()).toBe(fx.user.publicKey.toBase58());
    expect(ticket.insured).toBe(false);

    const activeEntry = await fx.program.account.activeEntry.fetch(fx.activeEntryPda);
    expect(activeEntry.owner.toBase58()).toBe(fx.user.publicKey.toBase58());

    const instanceAfter = await fx.program.account.gameInstance.fetch(fx.instancePda);
    expect(instanceAfter.nextTicketId.toNumber()).toBe(
      instanceBefore.nextTicketId.toNumber() + 1
    );
  });

  it("paid insured entry: moves premium to GLV and bumps insured count", async () => {
    const fx = await setupBuyTicketFixture();
    const total = fx.ticketPrice + fx.entryFee + fx.insurancePremium;

    const glvBefore = await tokenAmount(fx.client, fx.globalLiquidityVaults[0]);
    const instanceBefore = await fx.program.account.gameInstance.fetch(fx.instancePda);

    const payload = encodeOperatorPayload({
      user: fx.user.publicKey,
      instanceId: fx.instanceId,
      entryMode: 0,
      insured: true,
      entryMint: fx.mints[0].publicKey,
      entryTotalAmount: total,
      insurancePremiumAmount: fx.insurancePremium,
      expiresAt: nowTs(fx) + 60,
    });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    const buyIx = await buildBuyTicketIx(fx, {
      entryMint: fx.mints[0].publicKey,
      insured: true,
      entryTotalAmount: total,
      insurancePremiumAmount: fx.insurancePremium,
    });

    await sendBuyTicket(fx, edIx, buyIx);

    expect(await tokenAmount(fx.client, fx.globalLiquidityVaults[0])).toBe(
      glvBefore + BigInt(fx.insurancePremium)
    );
    const instanceAfter = await fx.program.account.gameInstance.fetch(fx.instancePda);
    expect(instanceAfter.insuredTicketsCount).toBe(
      instanceBefore.insuredTicketsCount + 1
    );
  });
});
