import { Keypair, Transaction } from "@solana/web3.js";
import {
  setupBuyTicketFixture,
  tokenAmount,
  type BuyTicketFixture,
} from "../helpers/buy-ticket-fixture";
import {
  buildRawEd25519Ix,
  buildV2Ix,
  encodeOperatorPayload,
  nowTs,
  OPERATOR_PAYLOAD_DOMAIN,
  sendV2,
  splitEd25519IxData,
  validEd25519Ix,
} from "../helpers/operator-proof";

// A valid, non-insured paid payload + the matching v2 instruction args.
async function base(fx: BuyTicketFixture, overrides: Partial<Parameters<typeof encodeOperatorPayload>[0]> = {}) {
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
  const v2Ix = await buildV2Ix(fx, {
    entryMint: fx.mints[0].publicKey,
    insured: false,
    entryTotalAmount: total,
    insurancePremiumAmount: 0,
  });
  return { total, payload, v2Ix };
}

describe("buy_ticket_v2 operator-proof adversarial checks", () => {
  it("rejects when the Ed25519 proof instruction is missing", async () => {
    const fx = await setupBuyTicketFixture();
    const before = await tokenAmount(fx.client, fx.userTokenAccounts[0]);
    const { v2Ix } = await base(fx);

    const tx = new Transaction().add(v2Ix);
    await expect(
      (fx.program.provider as any).sendAndConfirm(tx, [fx.user])
    ).rejects.toThrow();
    expect(await tokenAmount(fx.client, fx.userTokenAccounts[0])).toBe(before);
  });

  it("rejects a proof signed by a non-operator key", async () => {
    const fx = await setupBuyTicketFixture();
    const before = await tokenAmount(fx.client, fx.userTokenAccounts[0]);
    const fake = Keypair.generate();
    const { payload, v2Ix } = await base(fx);

    const edIx = validEd25519Ix(fake.secretKey, payload); // valid sig, wrong pubkey
    await expect(sendV2(fx, edIx, v2Ix)).rejects.toThrow();
    expect(await tokenAmount(fx.client, fx.userTokenAccounts[0])).toBe(before);
  });

  it("rejects an expired payload (expiry beyond TTL window)", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, v2Ix } = await base(fx, { expiresAt: nowTs(fx) + 100_000 });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendV2(fx, edIx, v2Ix)).rejects.toThrow();
  });

  it("rejects a payload whose expiry is in the past", async () => {
    const fx = await setupBuyTicketFixture();
    // Advance the chain clock so the (small, positive) expiry is in the past.
    const clock = fx.client.getClock();
    clock.unixTimestamp = clock.unixTimestamp + 1000n;
    fx.client.setClock(clock);

    const { payload, v2Ix } = await base(fx, { expiresAt: 10 });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendV2(fx, edIx, v2Ix)).rejects.toThrow();
  });

  it("rejects when the payload user does not match the tx user", async () => {
    const fx = await setupBuyTicketFixture();
    const attacker = Keypair.generate();
    const { payload, v2Ix } = await base(fx, { user: attacker.publicKey });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendV2(fx, edIx, v2Ix)).rejects.toThrow();
  });

  it("rejects when the payload amount does not match the tx args", async () => {
    const fx = await setupBuyTicketFixture();
    const total = fx.ticketPrice + fx.entryFee;
    const { v2Ix } = await base(fx);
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
    await expect(sendV2(fx, edIx, v2Ix)).rejects.toThrow();
  });

  it("rejects a payload with the wrong domain tag", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, v2Ix } = await base(fx, {
      domain: Buffer.from("BADDOM00", "latin1"),
    });
    const edIx = validEd25519Ix(fx.operator.secretKey, payload);
    await expect(sendV2(fx, edIx, v2Ix)).rejects.toThrow();
  });

  it("rejects an Ed25519 instruction with num_signatures != 1", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, v2Ix } = await base(fx);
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
    await expect(sendV2(fx, zeroSig, v2Ix)).rejects.toThrow();
  });

  it("rejects when two Ed25519 proof instructions are present", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, v2Ix } = await base(fx);
    const ed1 = validEd25519Ix(fx.operator.secretKey, payload);
    const ed2 = validEd25519Ix(fx.operator.secretKey, payload);
    const tx = new Transaction().add(ed1).add(ed2).add(v2Ix);
    await expect(
      (fx.program.provider as any).sendAndConfirm(tx, [fx.user])
    ).rejects.toThrow();
  });

  it("rejects a proof whose offset header points at another instruction", async () => {
    const fx = await setupBuyTicketFixture();
    const { payload, v2Ix } = await base(fx);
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
    await expect(sendV2(fx, forged, v2Ix)).rejects.toThrow();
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
      const v2Ix = await buildV2Ix(fx, {
        entryMint: fx.mints[0].publicKey,
        insured: false,
        entryTotalAmount: total,
        insurancePremiumAmount: 0,
      });
      return { edIx, v2Ix };
    };

    const first = await mk();
    await sendV2(fx, first.edIx, first.v2Ix);

    const second = await mk(); // fresh, validly-signed permit
    await expect(sendV2(fx, second.edIx, second.v2Ix)).rejects.toThrow();
  });
});
