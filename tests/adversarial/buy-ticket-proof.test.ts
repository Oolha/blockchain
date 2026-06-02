import { Keypair, Transaction } from "@solana/web3.js";
import {
  setupBuyTicketFixture,
  tokenAmount,
  type BuyTicketFixture,
} from "../helpers/buy-ticket-fixture";
import {
  buildBuyTicketIx,
  buildRawEd25519Ix,
  encodeOperatorPayload,
  nowTs,
  sendBuyTicket,
  splitEd25519IxData,
  validEd25519Ix,
} from "../helpers/operator-proof";

// A valid, non-insured paid payload + the matching buy_ticket instruction.
async function base(
  fx: BuyTicketFixture,
  overrides: Partial<Parameters<typeof encodeOperatorPayload>[0]> = {}
) {
  const total = fx.ticketPrice + fx.entryFee;
  const payload = encodeOperatorPayload({
    user: fx.user.publicKey,
    instanceId: fx.instanceId,
    entryMode: 0,
    insured: false,
    entryMint: fx.mints[0].publicKey,
    entryTotalAmount: total,
    insurancePremiumAmount: 0,
    expiresAt: nowTs(fx) + 60,
    ...overrides,
  });
  const buyIx = await buildBuyTicketIx(fx, {
    entryMint: fx.mints[0].publicKey,
    insured: false,
    entryTotalAmount: total,
    insurancePremiumAmount: 0,
  });
  return { total, payload, buyIx };
}

describe("buy_ticket operator-proof adversarial checks", () => {
  it("rejects when the Ed25519 proof instruction is missing", async () => {
    const fx = await setupBuyTicketFixture();
    const before = await tokenAmount(fx.client, fx.userTokenAccounts[0]);
    const { buyIx } = await base(fx);

    const tx = new Transaction().add(buyIx);
    await expect(
      (fx.program.provider as any).sendAndConfirm(tx, [fx.user])
    ).rejects.toThrow();
    expect(await tokenAmount(fx.client, fx.userTokenAccounts[0])).toBe(before);
  });

  it("rejects a proof signed by a non-operator key", async () => {
    const fx = await setupBuyTicketFixture();
    const before = await tokenAmount(fx.client, fx.userTokenAccounts[0]);
    const fake = Keypair.generate();
    const { payload, buyIx } = await base(fx);

    const edIx = validEd25519Ix(fake.secretKey, payload); // valid sig, wrong pubkey
    await expect(sendBuyTicket(fx, edIx, buyIx)).rejects.toThrow();
    expect(await tokenAmount(fx.client, fx.userTokenAccounts[0])).toBe(before);
  });

  it("rejects an expired payload (expiry beyond TTL window)", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, buyIx } = await base(fx, { expiresAt: nowTs(fx) + 100_000 });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendBuyTicket(fx, edIx, buyIx)).rejects.toThrow();
  });

  it("rejects a payload whose expiry is in the past", async () => {
    const fx = await setupBuyTicketFixture();
    // Advance the chain clock so the (small, positive) expiry is in the past.
    const clock = fx.client.getClock();
    clock.unixTimestamp = clock.unixTimestamp + 1000n;
    fx.client.setClock(clock);

    const { payload, buyIx } = await base(fx, { expiresAt: 10 });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendBuyTicket(fx, edIx, buyIx)).rejects.toThrow();
  });

  it("rejects when the payload user does not match the tx user", async () => {
    const fx = await setupBuyTicketFixture();
    const attacker = Keypair.generate();
    const { payload, buyIx } = await base(fx, { user: attacker.publicKey });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendBuyTicket(fx, edIx, buyIx)).rejects.toThrow();
  });

  it("rejects when the payload amount does not match the tx args", async () => {
    const fx = await setupBuyTicketFixture();
    const total = fx.ticketPrice + fx.entryFee;
    const { buyIx } = await base(fx);
    const payload = encodeOperatorPayload({
      user: fx.user.publicKey,
      instanceId: fx.instanceId,
      entryMode: 0,
      insured: false,
      entryMint: fx.mints[0].publicKey,
      entryTotalAmount: total + 1, // operator authorized a different amount
      insurancePremiumAmount: 0,
      expiresAt: nowTs(fx) + 60,
    });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendBuyTicket(fx, edIx, buyIx)).rejects.toThrow();
  });

  it("rejects a payload with the wrong domain tag", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, buyIx } = await base(fx, {
      domain: Buffer.from("BADDOM00", "latin1"),
    });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendBuyTicket(fx, edIx, buyIx)).rejects.toThrow();
  });

  it("rejects an Ed25519 instruction with num_signatures != 1", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, buyIx } = await base(fx);
    const valid = validEd25519Ix(fx.operator.secretKey, payload);
    const { publicKey, signature, message } = splitEd25519IxData(
      Buffer.from(valid.data)
    );
    const zeroSig = buildRawEd25519Ix({
      publicKey,
      signature,
      message,
      numSignatures: 0, // builtin verifies nothing; our guard requires exactly 1
    });
    await expect(sendBuyTicket(fx, zeroSig, buyIx)).rejects.toThrow();
  });

  it("rejects when two Ed25519 proof instructions are present", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, buyIx } = await base(fx);
    const ed1 = validEd25519Ix(fx.operator.secretKey, payload);
    const ed2 = validEd25519Ix(fx.operator.secretKey, payload);
    const tx = new Transaction().add(ed1).add(ed2).add(buyIx);
    await expect(
      (fx.program.provider as any).sendAndConfirm(tx, [fx.user])
    ).rejects.toThrow();
  });

  it("rejects a proof whose offset header points at another instruction", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, buyIx } = await base(fx);
    const valid = validEd25519Ix(fx.operator.secretKey, payload);
    const { publicKey, signature, message } = splitEd25519IxData(
      Buffer.from(valid.data)
    );
    // message_instruction_index = 3 (not this ix, not the 0xFFFF sentinel).
    const forged = buildRawEd25519Ix({
      publicKey,
      signature,
      message,
      msgIxIdx: 3,
    });
    await expect(sendBuyTicket(fx, forged, buyIx)).rejects.toThrow();
  });

  it("rejects replay of an authorized entry while one is active", async () => {
    const fx = await setupBuyTicketFixture();
    const total = fx.ticketPrice + fx.entryFee;
    const mk = async () => {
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
      return { edIx, buyIx };
    };

    const first = await mk();
    await sendBuyTicket(fx, first.edIx, first.buyIx);

    const second = await mk(); // fresh, validly-signed permit
    await expect(sendBuyTicket(fx, second.edIx, second.buyIx)).rejects.toThrow();
  });
});
