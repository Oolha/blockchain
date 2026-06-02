use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    transfer_checked, Mint, TokenAccount, TokenInterface, TransferChecked,
};

use crate::{
    constants::{ACTIVE_ENTRY_SEED, FACTORY_STATE_SEED, INSTANCE_SEED, TICKET_RECORD_SEED},
    errors::GamingStarsError,
    instructions::{guards, operator_proof, vaults},
    state::{ActiveEntry, EntryMode, FactoryState, GameInstance, TicketRecord, TicketStatus},
};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct BuyTicketArgs {
    pub entry_mode: EntryMode,
    pub entry_mint: Pubkey,
    pub insured: bool,
    pub entry_total_amount: u64,
    pub insurance_premium_amount: u64,
    pub external_ref: Option<[u8; 32]>,
}

#[derive(Accounts)]
pub struct BuyTicket<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    pub operator: Signer<'info>,
    pub payer_authority: Signer<'info>,
    #[account(seeds = [FACTORY_STATE_SEED], bump = factory_state.bump)]
    pub factory_state: Account<'info, FactoryState>,
    #[account(mut, seeds = [INSTANCE_SEED, &instance.instance_id.to_le_bytes()], bump = instance.bump)]
    pub instance: Account<'info, GameInstance>,
    #[account(
        init,
        payer = user,
        space = TicketRecord::SPACE,
        seeds = [TICKET_RECORD_SEED, instance.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub ticket_record: Account<'info, TicketRecord>,
    #[account(
        init,
        payer = user,
        space = ActiveEntry::SPACE,
        seeds = [ACTIVE_ENTRY_SEED, instance.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub active_entry: Account<'info, ActiveEntry>,
    pub entry_mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub payer_entry_token_account: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub treasury_vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub global_liquidity_vault: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: validated against PDA derivation and token owner checks.
    pub liquidity_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub dev_wallet_token_account: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

/// Single-signer paid entry: an Ed25519 operator-proof replaces the v1 cosigner,
/// so the user transaction has one signer and Phantom can simulate it.
#[derive(Accounts)]
pub struct BuyTicketV2<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    // No separate `payer_authority`: v2 is paid-only, so the user is the payer.
    // Keeping a single signer makes a 2-signer transaction unconstructible.
    #[account(seeds = [FACTORY_STATE_SEED], bump = factory_state.bump)]
    pub factory_state: Account<'info, FactoryState>,
    #[account(mut, seeds = [INSTANCE_SEED, &instance.instance_id.to_le_bytes()], bump = instance.bump)]
    pub instance: Account<'info, GameInstance>,
    #[account(
        init,
        payer = user,
        space = TicketRecord::SPACE,
        seeds = [TICKET_RECORD_SEED, instance.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub ticket_record: Account<'info, TicketRecord>,
    #[account(
        init,
        payer = user,
        space = ActiveEntry::SPACE,
        seeds = [ACTIVE_ENTRY_SEED, instance.key().as_ref(), user.key().as_ref()],
        bump
    )]
    pub active_entry: Account<'info, ActiveEntry>,
    pub entry_mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub payer_entry_token_account: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub treasury_vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub global_liquidity_vault: InterfaceAccount<'info, TokenAccount>,
    /// CHECK: validated against PDA derivation and token owner checks.
    pub liquidity_authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub dev_wallet_token_account: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
    /// CHECK: address-checked to be the Instructions sysvar; read via instruction
    /// introspection in `operator_proof::verify_and_extract`.
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID)]
    pub instruction_sysvar: UncheckedAccount<'info>,
}

pub fn buy_ticket_handler(mut ctx: Context<BuyTicket>, args: BuyTicketArgs) -> Result<()> {
    guards::assert_operator_wallet(&ctx.accounts.factory_state, &ctx.accounts.operator.key())?;

    let expected_payer_authority = match args.entry_mode {
        EntryMode::Paid => ctx.accounts.user.key(),
        EntryMode::Sponsored => ctx.accounts.operator.key(),
    };

    let program_id = ctx.program_id;
    let ticket_bump = ctx.bumps.ticket_record;
    let active_entry_bump = ctx.bumps.active_entry;
    let accs = &mut ctx.accounts;
    let user_key = accs.user.key();
    let payer_authority = accs.payer_authority.to_account_info();

    execute_buy_ticket(
        program_id,
        &accs.factory_state,
        &mut accs.instance,
        &mut accs.ticket_record,
        &mut accs.active_entry,
        &accs.entry_mint,
        &accs.payer_entry_token_account,
        &accs.treasury_vault,
        &accs.global_liquidity_vault,
        &accs.liquidity_authority,
        &accs.dev_wallet_token_account,
        &accs.token_program,
        &payer_authority,
        expected_payer_authority,
        user_key,
        ticket_bump,
        active_entry_bump,
        &args,
    )
}

pub fn buy_ticket_v2_handler(mut ctx: Context<BuyTicketV2>, args: BuyTicketArgs) -> Result<()> {
    // Paid-only; sponsored stays on v1.
    require!(
        args.entry_mode == EntryMode::Paid,
        GamingStarsError::InvalidEntryMode
    );

    let payload = operator_proof::verify_and_extract(
        &ctx.accounts.instruction_sysvar,
        &ctx.accounts.factory_state.operator_wallet,
    )?;
    let now_ts = Clock::get()?.unix_timestamp;
    operator_proof::assert_payload_matches(
        &payload,
        &operator_proof::OperatorPayloadExpectation {
            user: ctx.accounts.user.key(),
            instance_id: ctx.accounts.instance.instance_id,
            entry_mode: args.entry_mode,
            insured: args.insured,
            entry_mint: args.entry_mint,
            entry_total_amount: args.entry_total_amount,
            insurance_premium_amount: args.insurance_premium_amount,
            now_ts,
        },
    )?;

    let expected_payer_authority = ctx.accounts.user.key();

    let program_id = ctx.program_id;
    let ticket_bump = ctx.bumps.ticket_record;
    let active_entry_bump = ctx.bumps.active_entry;
    let accs = &mut ctx.accounts;
    let user_key = accs.user.key();
    // Paid v2: the user is the payer authority (single signer).
    let payer_authority = accs.user.to_account_info();

    execute_buy_ticket(
        program_id,
        &accs.factory_state,
        &mut accs.instance,
        &mut accs.ticket_record,
        &mut accs.active_entry,
        &accs.entry_mint,
        &accs.payer_entry_token_account,
        &accs.treasury_vault,
        &accs.global_liquidity_vault,
        &accs.liquidity_authority,
        &accs.dev_wallet_token_account,
        &accs.token_program,
        &payer_authority,
        expected_payer_authority,
        user_key,
        ticket_bump,
        active_entry_bump,
        &args,
    )
}

/// Shared body for `buy_ticket` (v1) and `buy_ticket_v2` so they cannot drift.
/// Callers handle operator auth and the payer-vs-mode resolution; the rest
/// (validation, transfers, state writes) is identical.
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_buy_ticket<'info>(
    program_id: &Pubkey,
    factory_state: &Account<'info, FactoryState>,
    instance: &mut Account<'info, GameInstance>,
    ticket_record: &mut Account<'info, TicketRecord>,
    active_entry: &mut Account<'info, ActiveEntry>,
    entry_mint: &InterfaceAccount<'info, Mint>,
    payer_entry_token_account: &InterfaceAccount<'info, TokenAccount>,
    treasury_vault: &InterfaceAccount<'info, TokenAccount>,
    global_liquidity_vault: &InterfaceAccount<'info, TokenAccount>,
    liquidity_authority: &UncheckedAccount<'info>,
    dev_wallet_token_account: &InterfaceAccount<'info, TokenAccount>,
    token_program: &Interface<'info, TokenInterface>,
    payer_authority: &AccountInfo<'info>,
    expected_payer_authority: Pubkey,
    user_key: Pubkey,
    ticket_bump: u8,
    active_entry_bump: u8,
    args: &BuyTicketArgs,
) -> Result<()> {
    guards::assert_instance_active(instance)?;
    guards::assert_not_game_over(instance)?;
    guards::assert_accepted_mint(instance, &args.entry_mint)?;

    require_keys_eq!(
        entry_mint.key(),
        args.entry_mint,
        GamingStarsError::InvalidMint
    );
    require_keys_eq!(
        payer_entry_token_account.mint,
        args.entry_mint,
        GamingStarsError::InvalidMint
    );
    require_keys_eq!(
        treasury_vault.mint,
        args.entry_mint,
        GamingStarsError::InvalidMint
    );
    require_keys_eq!(
        global_liquidity_vault.mint,
        args.entry_mint,
        GamingStarsError::InvalidMint
    );
    require_keys_eq!(
        dev_wallet_token_account.mint,
        args.entry_mint,
        GamingStarsError::InvalidMint
    );

    require_keys_eq!(
        payer_authority.key(),
        expected_payer_authority,
        GamingStarsError::InvalidPayerAuthority
    );

    require_keys_eq!(
        payer_entry_token_account.owner,
        payer_authority.key(),
        GamingStarsError::InvalidPayerAuthority
    );

    if args.insured {
        require!(
            args.entry_mode != EntryMode::Sponsored,
            GamingStarsError::SponsoredInsuranceNotAllowed
        );
        require!(
            instance.insured_tickets_count < instance.max_insured_tickets,
            GamingStarsError::MaxInsuredTicketsReached
        );
        guards::assert_supported_insurance_mint(instance, &args.entry_mint)?;
        require!(
            args.insurance_premium_amount == instance.insurance_premium,
            GamingStarsError::InvalidAmount
        );
    } else {
        require!(
            args.insurance_premium_amount == 0,
            GamingStarsError::InvalidAmount
        );
    }

    let principal_plus_insurance = instance
        .ticket_price
        .checked_add(args.insurance_premium_amount)
        .ok_or(GamingStarsError::ArithmeticOverflow)?;
    let expected_total = principal_plus_insurance
        .checked_add(instance.entry_fee)
        .ok_or(GamingStarsError::ArithmeticOverflow)?;

    require!(
        args.entry_total_amount == expected_total,
        GamingStarsError::InvalidAmount
    );

    vaults::assert_treasury_vault(
        program_id,
        &instance.key(),
        &args.entry_mint,
        &treasury_vault.key(),
    )?;
    vaults::assert_global_liquidity_vault(
        program_id,
        &args.entry_mint,
        &global_liquidity_vault.key(),
    )?;
    let (expected_liquidity_authority, _) = crate::state::derive_liquidity_authority(program_id);
    require_keys_eq!(
        expected_liquidity_authority,
        liquidity_authority.key(),
        GamingStarsError::VaultMismatch
    );
    require_keys_eq!(
        global_liquidity_vault.owner,
        liquidity_authority.key(),
        GamingStarsError::VaultMismatch
    );
    require_keys_eq!(
        dev_wallet_token_account.owner,
        factory_state.dev_wallet,
        GamingStarsError::VaultMismatch
    );

    let decimals = entry_mint.decimals;

    let transfer_to_treasury = TransferChecked {
        mint: entry_mint.to_account_info(),
        from: payer_entry_token_account.to_account_info(),
        to: treasury_vault.to_account_info(),
        authority: payer_authority.clone(),
    };
    transfer_checked(
        CpiContext::new(token_program.to_account_info(), transfer_to_treasury),
        instance.ticket_price,
        decimals,
    )?;

    if args.insured {
        let transfer_to_glv = TransferChecked {
            mint: entry_mint.to_account_info(),
            from: payer_entry_token_account.to_account_info(),
            to: global_liquidity_vault.to_account_info(),
            authority: payer_authority.clone(),
        };
        transfer_checked(
            CpiContext::new(token_program.to_account_info(), transfer_to_glv),
            args.insurance_premium_amount,
            decimals,
        )?;
    }

    let transfer_to_dev = TransferChecked {
        mint: entry_mint.to_account_info(),
        from: payer_entry_token_account.to_account_info(),
        to: dev_wallet_token_account.to_account_info(),
        authority: payer_authority.clone(),
    };
    transfer_checked(
        CpiContext::new(token_program.to_account_info(), transfer_to_dev),
        instance.entry_fee,
        decimals,
    )?;

    if args.insured {
        instance.insured_tickets_count = instance
            .insured_tickets_count
            .checked_add(1)
            .ok_or(GamingStarsError::ArithmeticOverflow)?;
    }

    let now_ts = Clock::get()?.unix_timestamp;
    let ticket_id = instance.next_ticket_id;

    ticket_record.instance_id = instance.instance_id;
    ticket_record.ticket_id = ticket_id;
    ticket_record.owner = user_key;
    ticket_record.entry_mint = args.entry_mint;
    ticket_record.entry_mode = args.entry_mode;
    ticket_record.paid_by = payer_authority.key();
    ticket_record.principal_amount = instance.ticket_price;
    ticket_record.insured = args.insured;
    ticket_record.created_at = now_ts;
    ticket_record.status = TicketStatus::Active;
    ticket_record.resolved_at = None;
    ticket_record.resolution_kind = None;
    ticket_record.external_ref = args.external_ref;
    ticket_record.bump = ticket_bump;

    active_entry.instance_id = instance.instance_id;
    active_entry.owner = user_key;
    active_entry.bump = active_entry_bump;

    instance.next_ticket_id = instance
        .next_ticket_id
        .checked_add(1)
        .ok_or(GamingStarsError::ArithmeticOverflow)?;
    instance.last_activity_ts = now_ts;
    instance.updated_at = now_ts;

    Ok(())
}
