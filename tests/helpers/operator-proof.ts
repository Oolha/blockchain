import {
  Ed25519Program,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { BN } from "@coral-xyz/anchor";
import { randomBytes } from "crypto";
import {
  activeEntryPda,
  operatorNoncePda,
  ticketPda,
  type BuyTicketFixture,
} from "./buy-ticket-fixture";

export const ED25519_PROGRAM_ID = new PublicKey(
  "Ed25519SigVerify111111111111111111111111111"
);

/** Must byte-match `OperatorPayload` in operator_proof.rs (122 bytes). */
export const OPERATOR_PAYLOAD_DOMAIN = Buffer.from("GSOPV2\0\0", "latin1"); // 8 bytes
export const OPERATOR_PAYLOAD_SIZE = 122;

export type OperatorPayloadInput = {
  user: PublicKey;
  instanceId: BN | number;
  entryMode: number; // 0 = Paid, 1 = Sponsored
  insured: boolean;
  entryMint: PublicKey;
  entryTotalAmount: BN | number;
  insurancePremiumAmount: BN | number;
  expiresAt: number;
  nonce?: Buffer; // 16 bytes
  domain?: Buffer; // override for adversarial tests
};

export function encodeOperatorPayload(p: OperatorPayloadInput): Buffer {
  const u64 = (v: BN | number) =>
    (BN.isBN(v) ? v : new BN(v)).toArrayLike(Buffer, "le", 8);
  const buf = Buffer.alloc(OPERATOR_PAYLOAD_SIZE);
  let o = 0;
  (p.domain ?? OPERATOR_PAYLOAD_DOMAIN).copy(buf, o);
  o += 8;
  p.user.toBuffer().copy(buf, o);
  o += 32;
  u64(p.instanceId).copy(buf, o);
  o += 8;
  buf.writeUInt8(p.entryMode, o);
  o += 1;
  buf.writeUInt8(p.insured ? 1 : 0, o);
  o += 1;
  p.entryMint.toBuffer().copy(buf, o);
  o += 32;
  u64(p.entryTotalAmount).copy(buf, o);
  o += 8;
  u64(p.insurancePremiumAmount).copy(buf, o);
  o += 8;
  new BN(p.expiresAt).toArrayLike(Buffer, "le", 8).copy(buf, o); // i64, positive
  o += 8;
  (p.nonce ?? Buffer.alloc(16)).copy(buf, o);
  return buf;
}

/** Valid Ed25519 sigverify instruction signed by `signerSecretKey` over `message`. */
export function validEd25519Ix(
  signerSecretKey: Uint8Array,
  message: Buffer
): TransactionInstruction {
  return Ed25519Program.createInstructionWithPrivateKey({
    privateKey: signerSecretKey,
    message,
  });
}

/**
 * Hand-crafted Ed25519 sigverify instruction so adversarial tests can corrupt
 * individual offset/index header fields. Layout matches the native builtin:
 * count(1) + pad(1) + 7 x u16 LE + pubkey(32) + sig(64) + message.
 */
export function buildRawEd25519Ix(opts: {
  publicKey: Buffer; // 32
  signature: Buffer; // 64
  message: Buffer;
  numSignatures?: number;
  sigIxIdx?: number;
  pkIxIdx?: number;
  msgIxIdx?: number;
}): TransactionInstruction {
  const pkOff = 16;
  const sigOff = pkOff + 32;
  const msgOff = sigOff + 64;
  const data = Buffer.alloc(msgOff + opts.message.length);
  data.writeUInt8(opts.numSignatures ?? 1, 0);
  data.writeUInt8(0, 1);
  data.writeUInt16LE(sigOff, 2);
  data.writeUInt16LE(opts.sigIxIdx ?? 0xffff, 4);
  data.writeUInt16LE(pkOff, 6);
  data.writeUInt16LE(opts.pkIxIdx ?? 0xffff, 8);
  data.writeUInt16LE(msgOff, 10);
  data.writeUInt16LE(opts.message.length, 12);
  data.writeUInt16LE(opts.msgIxIdx ?? 0xffff, 14);
  opts.publicKey.copy(data, pkOff);
  opts.signature.copy(data, sigOff);
  opts.message.copy(data, msgOff);
  return new TransactionInstruction({
    keys: [],
    programId: ED25519_PROGRAM_ID,
    data,
  });
}

/** Split a valid Ed25519 ix's data into its pubkey / signature / message parts. */
export function splitEd25519IxData(data: Buffer): {
  publicKey: Buffer;
  signature: Buffer;
  message: Buffer;
} {
  return {
    publicKey: data.subarray(16, 48),
    signature: data.subarray(48, 112),
    message: data.subarray(112),
  };
}

export function buyTicketAccounts(
  fx: BuyTicketFixture,
  mintIndex = 0,
  nonce: Buffer = Buffer.alloc(16)
) {
  return {
    user: fx.user.publicKey,
    factoryState: fx.factoryStatePda,
    instance: fx.instancePda,
    ticketRecord: ticketPda(fx.program.programId, fx.instancePda, fx.user.publicKey),
    activeEntry: activeEntryPda(fx.program.programId, fx.instancePda, fx.user.publicKey),
    operatorNonce: operatorNoncePda(fx.program.programId, fx.user.publicKey, nonce),
    entryMint: fx.mints[mintIndex].publicKey,
    payerEntryTokenAccount: fx.userTokenAccounts[mintIndex],
    treasuryVault: fx.treasuryVaults[mintIndex],
    globalLiquidityVault: fx.globalLiquidityVaults[mintIndex],
    liquidityAuthority: fx.liquidityAuthorityPda,
    devWalletTokenAccount: fx.devTokenAccounts[mintIndex],
    tokenProgram: TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
    instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
  } as any;
}

export type BuyArgs = {
  entryMint: PublicKey;
  insured: boolean;
  entryTotalAmount: BN | number;
  insurancePremiumAmount: BN | number;
  externalRef?: number[] | null;
  nonce?: Buffer;
};

/** Build the buy_ticket program instruction (paid; user is the only signer). */
export async function buildBuyTicketIx(
  fx: BuyTicketFixture,
  args: BuyArgs,
  mintIndex = 0
): Promise<TransactionInstruction> {
  const nonce = args.nonce ?? Buffer.alloc(16);
  return fx.program.methods
    .buyTicket({
      entryMode: { paid: {} },
      entryMint: args.entryMint,
      insured: args.insured,
      entryTotalAmount: new BN(args.entryTotalAmount),
      insurancePremiumAmount: new BN(args.insurancePremiumAmount),
      externalRef: args.externalRef ?? null,
      nonce: Array.from(nonce),
    } as any)
    .accounts(buyTicketAccounts(fx, mintIndex, nonce))
    .instruction();
}

/**
 * Assemble `[edIx, buyTicketIx]` and submit signed only by the user (single
 * program signer). The litesvm provider sets the fee payer to its own wallet and
 * co-signs it — the operator never signs the transaction.
 */
export async function sendBuyTicket(
  fx: BuyTicketFixture,
  edIx: TransactionInstruction,
  buyTicketIx: TransactionInstruction
): Promise<string> {
  const tx = new Transaction().add(edIx).add(buyTicketIx);
  return (fx.program.provider as any).sendAndConfirm(tx, [fx.user]);
}

/** Current litesvm wall-clock seconds (starts at 0 on boot). */
export function nowTs(fx: BuyTicketFixture): number {
  return Number(fx.client.getClock().unixTimestamp);
}

/**
 * Buy a ticket through the single-signer `buy_ticket` (Ed25519 operator proof) —
 * the standard setup primitive for tests that need an existing ticket. Defaults
 * to `fx.user` / mint 0 / not insured; override `user`/`payerAta`/`mintIndex`/
 * `insured` for multi-user or dual-mint scenarios. Amounts are derived from the
 * fixture's ticket price / fee / insurance premium.
 */
export async function buyTicketViaProof(
  fx: BuyTicketFixture,
  opts: {
    user?: Keypair;
    payerAta?: PublicKey;
    mintIndex?: number;
    insured?: boolean;
    nonce?: Buffer;
  } = {}
): Promise<string> {
  const user = opts.user ?? fx.user;
  const mintIndex = opts.mintIndex ?? 0;
  const insured = opts.insured ?? false;
  const premium = insured ? fx.insurancePremium : 0;
  const total = fx.ticketPrice + fx.entryFee + premium;
  const mint = fx.mints[mintIndex].publicKey;
  const payerAta = opts.payerAta ?? fx.userTokenAccounts[mintIndex];
  const nonce = opts.nonce ?? randomBytes(16);

  const payload = encodeOperatorPayload({
    user: user.publicKey,
    instanceId: fx.instanceId,
    entryMode: 0,
    insured,
    entryMint: mint,
    entryTotalAmount: total,
    insurancePremiumAmount: premium,
    expiresAt: nowTs(fx) + 60,
    nonce,
  });
  const edIx = validEd25519Ix(fx.operator.secretKey, payload);
  const buyIx = await fx.program.methods
    .buyTicket({
      entryMode: { paid: {} },
      entryMint: mint,
      insured,
      entryTotalAmount: new BN(total),
      insurancePremiumAmount: new BN(premium),
      externalRef: null,
      nonce: Array.from(nonce),
    } as any)
    .accounts({
      user: user.publicKey,
      factoryState: fx.factoryStatePda,
      instance: fx.instancePda,
      ticketRecord: ticketPda(fx.program.programId, fx.instancePda, user.publicKey),
      activeEntry: activeEntryPda(fx.program.programId, fx.instancePda, user.publicKey),
      operatorNonce: operatorNoncePda(fx.program.programId, user.publicKey, nonce),
      entryMint: mint,
      payerEntryTokenAccount: payerAta,
      treasuryVault: fx.treasuryVaults[mintIndex],
      globalLiquidityVault: fx.globalLiquidityVaults[mintIndex],
      liquidityAuthority: fx.liquidityAuthorityPda,
      devWalletTokenAccount: fx.devTokenAccounts[mintIndex],
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
    } as any)
    .instruction();

  const tx = new Transaction().add(edIx).add(buyIx);
  return (fx.program.provider as any).sendAndConfirm(tx, [user]);
}
