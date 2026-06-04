use anchor_lang::prelude::*;

use crate::{constants::OPERATOR_NONCE_SEED, errors::GamingStarsError, state::OperatorNonce};

/// Reclaims a consumed `operator_nonce` marker's rent to its payer, allowed only
/// after the proof can no longer be replayed (`now > expires_at`).
#[derive(Accounts)]
#[instruction(nonce: [u8; 16])]
pub struct CloseOperatorNonce<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(
        mut,
        seeds = [OPERATOR_NONCE_SEED, user.key().as_ref(), nonce.as_ref()],
        bump = operator_nonce.bump,
        close = user
    )]
    pub operator_nonce: Account<'info, OperatorNonce>,
}

pub fn close_operator_nonce_handler(
    ctx: Context<CloseOperatorNonce>,
    _nonce: [u8; 16],
) -> Result<()> {
    let now_ts = Clock::get()?.unix_timestamp;
    require!(
        now_ts > ctx.accounts.operator_nonce.expires_at,
        GamingStarsError::OperatorNonceNotExpired
    );
    Ok(())
}
