import { describe, expect, it } from 'vitest';
import { mixedPaymentCue } from '../src/services/receiptPaymentGuard.js';

// LEDG-69 (approved by the captain): a receipt attaches by itself only when it shows exactly one clearly
// recognized bank-card payment; every other payment cue waits in Needs you.
const slip = (...rows: string[]): string => ['CORNER MARKET', 'DATE 12/21/2026', 'TACO 84.00 N', ...rows].join('\n');

describe('fail-closed payment check', () => {
  it.each([
    ['cash back', slip('TOTAL 84.00', 'DEBIT ****1111 84.00 CASH BACK 10.00')],
    ['cash back in a note', slip('TOTAL 84.00 (CASH BACK 10.00)', 'DEBIT ****1111')],
    ['a second payment in cash', slip('TOTAL 84.00', 'VISA ****1111 74.00', 'CASH 10.00')],
    ['a gift card payment', slip('TOTAL 84.00', 'GIFT CARD 30.00', 'VISA ****1111 54.00')],
    ['store credit', slip('TOTAL 84.00', 'STORE CREDIT 30.00', 'VISA ****1111 54.00')],
    ['a second card brand', slip('TOTAL 84.00', 'VISA ****1111 54.00', 'MASTERCARD 30.00')],
    ['debit and credit labels', slip('TOTAL 84.00', 'CREDIT ****1111 54.00', 'DEBIT 30.00')],
    ['two masked card numbers', slip('TOTAL 84.00', 'CARD ****1111 54.00', 'CARD ****2222 30.00')],
    ['a fee on the payment line', slip('TOTAL 86.00', 'VISA ****1111 84.00 SURCHARGE 2.00')],
    ['two priced payments of one brand', slip('TOTAL 84.00', 'VISA ****1111 54.00 VISA 30.00')],
    ['two equal Visa payments on one row', slip('TOTAL 84.00', 'VISA ****1111 42.00 VISA 42.00')],
    ['a payment word it does not know', slip('TOTAL 84.00', 'PAID BY ZELLO 84.00')],
  ])('sends %s to Needs you', (_name, text) => {
    expect(mixedPaymentCue(text)).not.toBeNull();
  });

  it.each([
    ['one masked Visa', slip('TOTAL 84.00', 'VISA ****1111 84.00')],
    ['a paid-by line', slip('TOTAL 84.00', 'PAID BY VISA ****1111 84.00')],
    ['a phone wallet', slip('TOTAL 84.00', 'APPLE PAY VISA ****1111 84.00')],
    ['the same card printed twice', slip('TOTAL 84.00', 'VISA ****1111 84.00', 'AMOUNT 84.00 VISA ****1111')],
    ['one payment shown twice with its amount', slip('TOTAL 84.00', 'VISA ****1111 84.00', 'AMOUNT 84.00 VISA ****1111')],
    ['one payment printed twice with the same number', slip('TOTAL 84.00', 'VISA ****1111 84.00', 'VISA ****1111 84.00')],
    ['a greeting card item beside one card payment', slip('GREETING CARD 4.00 N', 'TOTAL 84.00', 'VISA ****1111 84.00')],
    ['an approval status', slip('TOTAL 84.00', 'DEBIT CARD ****1111 84.00', 'PAYMENT APPROVED')],
    ['a cashier name', slip('CASHIER ANN', 'TOTAL 84.00', 'MASTERCARD ****2222 84.00')],
    ['a service charge that is not on a payment line', slip('SERVICE CHARGE 4.00', 'TOTAL 88.00', 'VISA ****1111 88.00')],
  ])('leaves %s to attach by itself', (_name, text) => {
    expect(mixedPaymentCue(text)).toBeNull();
  });
});
