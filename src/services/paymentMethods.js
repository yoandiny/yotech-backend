const ALIASES = {
  cash: 'cash',
  espece: 'cash',
  especes: 'cash',
  caisse: 'cash',
  transfer: 'transfer',
  virement: 'transfer',
  banque: 'transfer',
  bank: 'transfer',
  orange_money: 'orange_money',
  orange: 'orange_money',
  om: 'orange_money',
  mvola: 'mvola',
  mv: 'mvola'
};

export const PAYMENT_METHODS = ['cash', 'transfer', 'orange_money', 'mvola'];

export const normalizePaymentMethod = (value) => {
  const key = String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, '_');
  return ALIASES[key] || null;
};

export const pickCashAccountByMethod = (cashAccounts, method) => {
  const normalized = normalizePaymentMethod(method);
  if (!normalized || !Array.isArray(cashAccounts)) return null;

  const byCode = (code) => cashAccounts.find((item) => String(item.account_code) === code);
  if (normalized === 'cash') {
    return byCode('531') || cashAccounts.find((item) => item.kind === 'cash') || null;
  }
  if (normalized === 'transfer') {
    return byCode('512') || cashAccounts.find((item) => item.kind === 'bank') || null;
  }
  if (normalized === 'orange_money') {
    return byCode('5172') || cashAccounts.find((item) => /orange/i.test(item.name || '')) || null;
  }
  if (normalized === 'mvola') {
    return byCode('5171') || cashAccounts.find((item) => /mvola/i.test(item.name || '')) || null;
  }
  return null;
};

export const resolveTransactionCash = (transaction, cashAccounts) => {
  const methodCash = pickCashAccountByMethod(cashAccounts, transaction.payment_method);
  if (methodCash) return methodCash;
  return cashAccounts.find((item) => Number(item.id) === Number(transaction.cash_account_id))
    || cashAccounts.find((item) => item.kind === 'bank')
    || cashAccounts[0]
    || null;
};
