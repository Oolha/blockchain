import { setupBuyTicketFixture } from "../helpers/buy-ticket-fixture";
import { buyTicketViaProof } from "../helpers/operator-proof";

describe("insured cap guard", () => {
  it("allows up to max insured tickets and rejects overflow", async () => {
    const fx = await setupBuyTicketFixture({ maxInsuredTickets: 2 });

    const buyers = [
      { user: fx.user, payerAta: fx.userTokenAccounts[0] },
      { user: fx.operator, payerAta: fx.operatorTokenAccounts[0] },
    ];
    for (const [, buyer] of buyers.entries()) {
      await buyTicketViaProof(fx, {
        user: buyer.user,
        payerAta: buyer.payerAta,
        insured: true,
      });
    }

    const instance = await fx.program.account.gameInstance.fetch(fx.instancePda);
    expect(instance.insuredTicketsCount).toBe(2);

    await expect(
      buyTicketViaProof(fx, {
        user: fx.masterWallet,
        payerAta: fx.masterTokenAccounts[0],
        insured: true,
      })
    ).rejects.toThrow();
  });
});
