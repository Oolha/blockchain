import { setupBuyTicketFixture } from "../helpers/buy-ticket-fixture";
import { buyTicketViaProof } from "../helpers/operator-proof";

describe("insurance mint validation", () => {
  it("accepts insured entries for configured insurance mints", async () => {
    const fx = await setupBuyTicketFixture({
      acceptedMintsCount: 2,
      insuranceMintIndexes: [0, 1],
      maxInsuredTickets: 3,
    });

    const buyers = [
      { user: fx.user, payerAta: fx.userTokenAccounts[0] },
      { user: fx.operator, payerAta: fx.operatorTokenAccounts[1] },
    ];
    for (const [mintIndex, buyer] of buyers.entries()) {
      await buyTicketViaProof(fx, {
        user: buyer.user,
        payerAta: buyer.payerAta,
        mintIndex,
        insured: true,
      });
    }
  });

  it("rejects insured entry when mint is not in insurance set", async () => {
    const fx = await setupBuyTicketFixture({
      acceptedMintsCount: 3,
      insuranceMintIndexes: [0, 1],
    });

    await expect(
      buyTicketViaProof(fx, { mintIndex: 2, insured: true })
    ).rejects.toThrow();
  });
});
