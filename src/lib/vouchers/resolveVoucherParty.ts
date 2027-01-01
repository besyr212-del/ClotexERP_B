import { normalizeSearch } from '../searchNormalize';

export type VoucherPartyKind = 'CUSTOMER' | 'SUPPLIER' | 'PARTNER' | 'GL_ACCOUNT' | 'OTHER';

export interface NamedPartyOption {
  id: string;
  name: string;
}

export interface ResolvedVoucherParty {
  partyType: VoucherPartyKind;
  partyId: string | null;
  partyName: string;
}

export type VoucherPartyFocusTarget = 'PARTY_SEARCH' | 'OTHER_NAME' | 'MANUAL_NAME';

export type ResolveVoucherPartyResult =
  | {
      ok: true;
      party: ResolvedVoucherParty;
      reason?: undefined;
      matchedKind?: undefined;
      focusTarget?: undefined;
      message?: undefined;
    }
  | {
      ok: false;
      party?: undefined;
      reason: 'SELECT_FROM_LIST' | 'MANUAL_MATCHES_REGISTERED' | 'EMPTY_OTHER_NAME';
      matchedKind?: 'CUSTOMER' | 'SUPPLIER';
      focusTarget: VoucherPartyFocusTarget;
      message: string;
    };

export interface ResolveVoucherPartyInput {
  voucherKind: 'RECEIPT' | 'PAYMENT';
  partyKind: VoucherPartyKind;
  partyId: string;
  partyName: string;
  glName: string;
  customers: NamedPartyOption[];
  suppliers: NamedPartyOption[];
  partnerAccounts: NamedPartyOption[];
  editingSavedPartyName?: string | null;
  tv: (key: string, options?: Record<string, unknown>) => string;
}

export function findMatchingRegisteredParty(
  rawName: string,
  customers: NamedPartyOption[],
  suppliers: NamedPartyOption[],
  preferKind: 'CUSTOMER' | 'SUPPLIER' = 'CUSTOMER',
): { kind: 'CUSTOMER' | 'SUPPLIER'; party: NamedPartyOption } | null {
  const target = normalizeSearch(rawName);
  if (!target) return null;

  const matchIn = (rows: NamedPartyOption[]) =>
    rows.find((row) => {
      const n = normalizeSearch(row.name);
      return Boolean(n) && n === target;
    }) ?? null;

  const groups: Array<{ kind: 'CUSTOMER' | 'SUPPLIER'; rows: NamedPartyOption[] }> =
    preferKind === 'SUPPLIER'
      ? [
          { kind: 'SUPPLIER', rows: suppliers },
          { kind: 'CUSTOMER', rows: customers },
        ]
      : [
          { kind: 'CUSTOMER', rows: customers },
          { kind: 'SUPPLIER', rows: suppliers },
        ];

  for (const group of groups) {
    const found = matchIn(group.rows);
    if (found) return { kind: group.kind, party: found };
  }
  return null;
}

export function resolveVoucherParty(input: ResolveVoucherPartyInput): ResolveVoucherPartyResult {
  const {
    voucherKind,
    partyKind,
    partyId,
    partyName,
    glName,
    customers,
    suppliers,
    partnerAccounts,
    editingSavedPartyName,
    tv,
  } = input;

  if (partyKind === 'GL_ACCOUNT') {
    return {
      ok: true,
      party: {
        partyType: 'GL_ACCOUNT',
        partyId: partyId || null,
        partyName: glName || 'حساب محاسبي',
      },
    };
  }

  const preferRegisteredKind: 'CUSTOMER' | 'SUPPLIER' =
    partyKind === 'SUPPLIER' || (partyKind === 'OTHER' && voucherKind === 'PAYMENT')
      ? 'SUPPLIER'
      : 'CUSTOMER';

  if (partyKind === 'CUSTOMER' || partyKind === 'SUPPLIER' || partyKind === 'PARTNER') {
    if (partyId) {
      const source =
        partyKind === 'CUSTOMER'
          ? customers
          : partyKind === 'SUPPLIER'
            ? suppliers
            : partnerAccounts;
      const found = source.find((x) => x.id === partyId);
      const resolvedName = String(found?.name || editingSavedPartyName || '').trim();
      if (resolvedName) {
        return {
          ok: true,
          party: {
            partyType: partyKind,
            partyId,
            partyName: resolvedName,
          },
        };
      }
    }

    const manualName = partyName.trim();
    if (!manualName) {
      const msgKey =
        partyKind === 'CUSTOMER'
          ? 'selectCustomerFromList'
          : partyKind === 'SUPPLIER'
            ? 'selectSupplierFromList'
            : 'selectPartnerFromList';
      return {
        ok: false,
        reason: 'SELECT_FROM_LIST',
        focusTarget: 'PARTY_SEARCH',
        message: tv(msgKey),
      };
    }

    const matchedRegistered = findMatchingRegisteredParty(
      manualName,
      customers,
      suppliers,
      preferRegisteredKind,
    );
    if (matchedRegistered) {
      return {
        ok: false,
        reason: 'MANUAL_MATCHES_REGISTERED',
        matchedKind: matchedRegistered.kind,
        focusTarget: partyKind === matchedRegistered.kind ? 'PARTY_SEARCH' : 'MANUAL_NAME',
        message: tv(
          matchedRegistered.kind === 'CUSTOMER' ? 'manualMatchesCustomer' : 'manualMatchesSupplier',
          { name: matchedRegistered.party.name },
        ),
      };
    }

    return {
      ok: true,
      party: {
        partyType: 'OTHER',
        partyId: null,
        partyName: manualName,
      },
    };
  }

  // partyKind === 'OTHER'
  const otherName = partyName.trim();
  if (!otherName) {
    return {
      ok: false,
      reason: 'EMPTY_OTHER_NAME',
      focusTarget: 'OTHER_NAME',
      message: tv(voucherKind === 'RECEIPT' ? 'otherPayerNameRequired' : 'otherBeneficiaryNameRequired'),
    };
  }

  const matchedRegistered = findMatchingRegisteredParty(
    otherName,
    customers,
    suppliers,
    preferRegisteredKind,
  );
  if (matchedRegistered) {
    return {
      ok: false,
      reason: 'MANUAL_MATCHES_REGISTERED',
      matchedKind: matchedRegistered.kind,
      focusTarget: 'OTHER_NAME',
      message: tv(
        matchedRegistered.kind === 'CUSTOMER' ? 'manualMatchesCustomer' : 'manualMatchesSupplier',
        { name: matchedRegistered.party.name },
      ),
    };
  }

  return {
    ok: true,
    party: {
      partyType: 'OTHER',
      partyId: null,
      partyName: otherName,
    },
  };
}
