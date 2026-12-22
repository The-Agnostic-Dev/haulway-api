import type { Currency } from '../../lib/money.js';

export interface Bank {
  code: string;
  name: string;
  digits: number;
}

const BANKS: Record<Currency, Bank[]> = {
  NGN: [
    { code: '044', name: 'Access Bank', digits: 10 },
    { code: '050', name: 'Ecobank', digits: 10 },
    { code: '011', name: 'First Bank', digits: 10 },
    { code: '214', name: 'FCMB', digits: 10 },
    { code: '058', name: 'GTBank', digits: 10 },
    { code: '50211', name: 'Kuda', digits: 10 },
    { code: '50515', name: 'Moniepoint', digits: 10 },
    { code: '999992', name: 'OPay', digits: 10 },
    { code: '221', name: 'Stanbic IBTC', digits: 10 },
    { code: '232', name: 'Sterling Bank', digits: 10 },
    { code: '033', name: 'UBA', digits: 10 },
    { code: '035', name: 'Wema Bank', digits: 10 },
    { code: '057', name: 'Zenith Bank', digits: 10 },
  ],
  GHS: [
    { code: 'GCB', name: 'GCB Bank', digits: 13 },
    { code: 'ECO', name: 'Ecobank Ghana', digits: 13 },
    { code: 'ABS', name: 'Absa Ghana', digits: 13 },
    { code: 'MTN', name: 'MTN MoMo', digits: 10 },
    { code: 'TLC', name: 'Telecel Cash', digits: 10 },
  ],
  KES: [
    { code: '01', name: 'KCB', digits: 10 },
    { code: '68', name: 'Equity Bank', digits: 13 },
    { code: '11', name: 'Co-operative Bank', digits: 14 },
    { code: '03', name: 'Absa Kenya', digits: 10 },
    { code: 'MPESA', name: 'M-Pesa', digits: 10 },
  ],
};

export const listBanks = (currency: Currency) => BANKS[currency];
export const findBank = (currency: Currency, code: string) =>
  BANKS[currency].find((b) => b.code === code);
export const validAccountNumber = (bank: Bank, number: string) =>
  new RegExp(`^\\d{${bank.digits}}$`).test(number);
