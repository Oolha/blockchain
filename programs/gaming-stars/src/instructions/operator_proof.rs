use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::instructions::load_instruction_at_checked;

use crate::errors::GamingStarsError;
use crate::state::EntryMode;

const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
pub const OPERATOR_PAYLOAD_DOMAIN: [u8; 8] = *b"GSOPV2\0\0";
pub const OPERATOR_PROOF_TTL_SECS: i64 = 120;
const MAX_SCANNED_IXS: usize = 64;

// Ed25519 builtin ix data: num_signatures(u8) + padding(u8) + a 7x u16-LE offsets
// struct {sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_size, msg_ix}.
const ED25519_HEADER_LEN: usize = 16;
const SIG_LEN: usize = 64;
const PUBKEY_LEN: usize = 32;

/// Operator authorization signed off-chain and carried in the Ed25519 ix. Plain
/// borsh (not `#[account]`) so the backend reproduces the exact signed bytes.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct OperatorPayload {
    pub domain: [u8; 8],
    pub user: Pubkey,
    pub instance_id: u64,
    pub entry_mode: u8,
    pub insured: u8,
    pub entry_mint: Pubkey,
    pub entry_total_amount: u64,
    pub insurance_premium_amount: u64,
    pub expires_at: i64,
    pub nonce: [u8; 16],
}

impl OperatorPayload {
    pub const SIZE: usize = 8 + 32 + 8 + 1 + 1 + 32 + 8 + 8 + 8 + 16; // 122
}

pub struct OperatorPayloadExpectation {
    pub user: Pubkey,
    pub instance_id: u64,
    pub entry_mode: EntryMode,
    pub insured: bool,
    pub entry_mint: Pubkey,
    pub entry_total_amount: u64,
    pub insurance_premium_amount: u64,
    pub now_ts: i64,
}

fn read_u16_le(data: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([data[off], data[off + 1]])
}

/// Returns the `OperatorPayload` the Ed25519 builtin cryptographically verified.
/// The builtin proves `signature` valid over `(public_key, message)` at the
/// header offsets; we read pubkey/message through those same offsets and pin
/// every `*_instruction_index` to this ix, so what we read is exactly what was
/// verified — defeating offsets that source it from another instruction.
pub fn verify_and_extract(
    instruction_sysvar: &UncheckedAccount,
    expected_operator: &Pubkey,
) -> Result<OperatorPayload> {
    let ix_account = instruction_sysvar.to_account_info();

    // Scan dynamically for exactly one Ed25519 ix (never hardcode an index —
    // wallets may inject/shift instructions).
    let mut found: Option<(usize, Vec<u8>)> = None;
    let mut i: usize = 0;
    loop {
        match load_instruction_at_checked(i, &ix_account) {
            Ok(ix) => {
                if ix.program_id == ED25519_PROGRAM_ID {
                    require!(found.is_none(), GamingStarsError::InvalidOperatorProof);
                    found = Some((i, ix.data));
                }
            }
            Err(_) => break,
        }
        i = i
            .checked_add(1)
            .ok_or(GamingStarsError::InvalidOperatorProof)?;
        require!(i < MAX_SCANNED_IXS, GamingStarsError::InvalidOperatorProof);
    }

    let (ed_index, data) = found.ok_or(GamingStarsError::MissingOperatorProof)?;

    require!(
        data.len() >= ED25519_HEADER_LEN,
        GamingStarsError::InvalidOperatorProof
    );
    // Reject 0 signatures: it passes the builtin trivially with nothing verified.
    require!(data[0] == 1, GamingStarsError::InvalidOperatorProof);

    let sig_off = read_u16_le(&data, 2) as usize;
    let sig_ix_idx = read_u16_le(&data, 4);
    let pk_off = read_u16_le(&data, 6) as usize;
    let pk_ix_idx = read_u16_le(&data, 8);
    let msg_off = read_u16_le(&data, 10) as usize;
    let msg_size = read_u16_le(&data, 12) as usize;
    let msg_ix_idx = read_u16_le(&data, 14);

    // web3.js emits 0xFFFF ("current instruction"); accept it or the literal scan
    // index, but never a reference into a different instruction.
    let ed_index_u16 =
        u16::try_from(ed_index).map_err(|_| error!(GamingStarsError::InvalidOperatorProof))?;
    let points_here = |idx: u16| idx == u16::MAX || idx == ed_index_u16;
    require!(points_here(sig_ix_idx), GamingStarsError::InvalidOperatorProof);
    require!(points_here(pk_ix_idx), GamingStarsError::InvalidOperatorProof);
    require!(points_here(msg_ix_idx), GamingStarsError::InvalidOperatorProof);

    let pk_end = pk_off
        .checked_add(PUBKEY_LEN)
        .ok_or(GamingStarsError::InvalidOperatorProof)?;
    let sig_end = sig_off
        .checked_add(SIG_LEN)
        .ok_or(GamingStarsError::InvalidOperatorProof)?;
    let msg_end = msg_off
        .checked_add(msg_size)
        .ok_or(GamingStarsError::InvalidOperatorProof)?;
    require!(pk_end <= data.len(), GamingStarsError::InvalidOperatorProof);
    require!(sig_end <= data.len(), GamingStarsError::InvalidOperatorProof);
    require!(msg_end <= data.len(), GamingStarsError::InvalidOperatorProof);
    require!(
        msg_size == OperatorPayload::SIZE,
        GamingStarsError::InvalidOperatorProof
    );

    let mut pk_bytes = [0u8; PUBKEY_LEN];
    pk_bytes.copy_from_slice(&data[pk_off..pk_end]);
    let signer_pubkey = Pubkey::new_from_array(pk_bytes);
    require_keys_eq!(
        signer_pubkey,
        *expected_operator,
        GamingStarsError::InvalidOperatorProof
    );

    let payload = OperatorPayload::try_from_slice(&data[msg_off..msg_end])
        .map_err(|_| error!(GamingStarsError::InvalidOperatorProof))?;
    require!(
        payload.domain == OPERATOR_PAYLOAD_DOMAIN,
        GamingStarsError::InvalidOperatorProof
    );

    Ok(payload)
}

pub fn assert_payload_matches(
    payload: &OperatorPayload,
    expected: &OperatorPayloadExpectation,
) -> Result<()> {
    require_keys_eq!(
        payload.user,
        expected.user,
        GamingStarsError::OperatorProofMismatch
    );
    require!(
        payload.instance_id == expected.instance_id,
        GamingStarsError::OperatorProofMismatch
    );
    require!(
        payload.entry_mode == expected.entry_mode as u8,
        GamingStarsError::OperatorProofMismatch
    );
    require!(
        payload.insured == expected.insured as u8,
        GamingStarsError::OperatorProofMismatch
    );
    require_keys_eq!(
        payload.entry_mint,
        expected.entry_mint,
        GamingStarsError::OperatorProofMismatch
    );
    require!(
        payload.entry_total_amount == expected.entry_total_amount,
        GamingStarsError::OperatorProofMismatch
    );
    require!(
        payload.insurance_premium_amount == expected.insurance_premium_amount,
        GamingStarsError::OperatorProofMismatch
    );
    require!(
        expected.now_ts <= payload.expires_at,
        GamingStarsError::OperatorProofExpired
    );
    // Clamp far-future expiries so a wrong backend clock can't mint long-lived permits.
    let max_expiry = expected
        .now_ts
        .checked_add(OPERATOR_PROOF_TTL_SECS)
        .ok_or(GamingStarsError::OperatorProofExpired)?;
    require!(
        payload.expires_at <= max_expiry,
        GamingStarsError::OperatorProofExpired
    );
    Ok(())
}
