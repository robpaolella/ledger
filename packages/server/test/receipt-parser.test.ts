import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseReceiptText } from '../src/services/receiptParser.js';

// Intent: the built-in reader pulls store, date, total, card charge, last four, item lines and tax
// marks out of receipt text with rules alone (LEDG-41 reader answer "builtin-plus-ai"). The two
// fixtures are the real Tesseract output of the synthetic Target receipt, clean and blurred.
const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures/receipts', name), 'utf8');

describe('parseReceiptText on real OCR output', () => {
  it('reads every field of the clean synthetic Target receipt', () => {
    const r = parseReceiptText(fixture('target-clean.txt'));
    expect(r).toMatchObject({
      storeName: 'TARGET', purchaseDate: '2026-12-19', total: 25.7, subtotal: 24, tax: 1.7,
      cardCharge: 25.7, cardLastFour: '7733', isRefund: false,
    });
    expect(r.items).toEqual([
      { description: 'DOVE DEO STICK', quantity: null, amount: 5, taxed: true },
      { description: 'GG SHRD CHEDDAR', quantity: null, amount: 4, taxed: false },
      { description: 'GG 2% MILK GAL', quantity: null, amount: 3, taxed: false },
      { description: 'BLD BLOCKS SET', quantity: null, amount: 12, taxed: true },
    ]);
  });

  it('keeps the card digits unknown when the photo misreads them (R733), and still reads the rest', () => {
    const r = parseReceiptText(fixture('target-blurred.txt'));
    expect(r.cardLastFour).toBeNull();
    expect(r).toMatchObject({ storeName: 'TARGET', purchaseDate: '2026-12-19', total: 25.7, cardCharge: 25.7 });
    expect(r.items.map((i) => [i.amount, i.taxed])).toEqual([[5, true], [4, false], [3, false], [12, true]]);
  });
});

describe('parseReceiptText rules', () => {
  const grocery = [
    'PUBLIX SUPER MARKETS',
    'Store #1234',
    '3/4/26 11:08 AM',
    'ORGANIC BANANAS F 2.49',
    '2 @ 1.99',
    'PAPER TOWELS 8PK T 3.98',
    'COUPON -1.00',
    'SUBTOTAL 5.47',
    'SALES TAX 6.5% 0.26',
    'TOTAL 5.73',
    'MASTERCARD XXXXXXXXXXXX4412 5.73',
  ].join('\n');

  it('reads two-digit years, quantities, coupons, and a card number printed as a mask', () => {
    const r = parseReceiptText(grocery);
    expect(r).toMatchObject({ storeName: 'PUBLIX SUPER MARKETS', purchaseDate: '2026-03-04', total: 5.73, tax: 0.26, cardLastFour: '4412' });
    expect(r.items).toEqual([
      { description: 'ORGANIC BANANAS', quantity: 2, amount: 2.49, taxed: false },
      { description: 'PAPER TOWELS 8PK', quantity: null, amount: 3.98, taxed: true },
      { description: 'COUPON', quantity: null, amount: -1, taxed: null },
    ]);
  });

  it('keeps products whose names start like a footer word (CASHEWS, APPLES, TENDERLOIN) and still drops the footer', () => {
    const r = parseReceiptText(['CORNER GROCER', '3/4/26', 'CASHEWS 6.00', 'APPLES 3.50', 'TENDERLOIN 12.00', 'SUBTOTAL 21.50', 'TOTAL 21.50', 'CASH 25.00', 'CHANGE 3.50'].join('\n'));
    expect(r.items.map((i) => [i.description, i.amount])).toEqual([['CASHEWS', 6], ['APPLES', 3.5], ['TENDERLOIN', 12]]);
    expect(r.total).toBe(21.5);
  });

  it('does not take the store number as card digits', () => {
    expect(parseReceiptText('WALGREENS\nSTORE #4821\nTOTAL 9.99').cardLastFour).toBeNull();
  });

  it('does not mistake TOTAL SAVINGS for the total', () => {
    const r = parseReceiptText('COSTCO\n01/02/2026\nTOTAL SAVINGS 4.00\nSUBTOTAL 40.00\nTAX 0.00\nTOTAL 40.00');
    expect(r.total).toBe(40);
  });

  it('adds up separate tax lines but uses a printed TOTAL TAX alone', () => {
    expect(parseReceiptText('SHOP\n1/1/2026\nSTATE TAX 1.00\nCOUNTY TAX 0.50\nTOTAL 11.50').tax).toBe(1.5);
    expect(parseReceiptText('SHOP\n1/1/2026\nSTATE TAX 1.00\nCOUNTY TAX 0.50\nTOTAL TAX 1.50\nTOTAL 11.50').tax).toBe(1.5);
  });

  it('reads a tip line and a written-out date', () => {
    const r = parseReceiptText('JOES DINER\nDec 5, 2026\nSUBTOTAL 20.00\nTIP 4.00\nTOTAL 24.00\nVISA ****0099 24.00');
    expect(r).toMatchObject({ purchaseDate: '2026-12-05', tip: 4, total: 24, cardLastFour: '0099' });
  });

  it('uses the first tender line as the card charge when payment was split', () => {
    const r = parseReceiptText('HARDWARE CO\n2/2/2026\nTOTAL 80.00\nVISA ****1111 50.00\nCASH 30.00');
    expect(r.cardCharge).toBe(50);
  });

  it('recognizes a refund receipt', () => {
    expect(parseReceiptText('TARGET\n1/5/2026\nMERCHANDISE RETURN\nTOTAL 12.00').isRefund).toBe(true);
  });

  it('returns nothing for text with no receipt in it', () => {
    const r = parseReceiptText('');
    expect(r).toMatchObject({ storeName: null, purchaseDate: null, total: null, items: [] });
  });

  it('rejects an impossible date', () => {
    expect(parseReceiptText('SHOP\n13/45/2026\nTOTAL 5.00').purchaseDate).toBeNull();
  });
});

describe('parseReceiptText card brand and wallet (LEDG-49 rule 10)', () => {
  const receipt = (tender: string[]) => ['SAMPLE TACOS', '12/19/2026', 'BURRITO 9.00 T', 'TOTAL 9.00', ...tender].join('\n');

  it('reads the brand from the card line of a receipt', () => {
    expect(parseReceiptText(fixture('target-clean.txt'))).toMatchObject({ cardBrand: 'VISA', wallet: null });
  });

  it('reads a wallet word from the tender line, with the number the phone printed', () => {
    expect(parseReceiptText(receipt(['APPLE PAY VISA ****6650 9.00']))).toMatchObject({ cardBrand: 'VISA', wallet: 'APPLE PAY', cardLastFour: '6650' });
    expect(parseReceiptText(receipt(['GOOGLE PAY MASTERCARD ****1177 9.00']))).toMatchObject({ cardBrand: 'MASTERCARD', wallet: 'GOOGLE PAY' });
    expect(parseReceiptText(receipt(['AMEX CHARGE ****3009 9.00']))).toMatchObject({ cardBrand: 'AMEX', wallet: null });
  });

  it('leaves both empty when no tender line says them, and never reads a product named after a brand', () => {
    const r = parseReceiptText(['SAMPLE TACOS', '12/19/2026', 'DISCOVER CHANNEL MUG 9.00 T', 'TOTAL 9.00', 'CASH 10.00'].join('\n'));
    expect(r).toMatchObject({ cardBrand: null, wallet: null });
  });
});

describe('parseReceiptText tender', () => {
  // Intent (review of LEDG-45): the amount, digits and brand all come from the card's own tender line, and
  // a receipt paid only in cash is told apart from one whose card details are unreadable.
  it('ignores a gift card product above the total and reads the real tender line', () => {
    const r = parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'VISA GIFT CARD 50.00', 'BREAD 4.00 N', 'TOTAL 54.00', 'DISCOVER ****2200 54.00'].join('\n'));
    expect(r).toMatchObject({ cardCharge: 54, cardBrand: 'DISCOVER', cardLastFour: '2200', tender: 'card' });
  });

  it('marks a cash-only receipt, and leaves a receipt with no tender lines unknown', () => {
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 4.00', 'CASH 5.00', 'CHANGE 1.00'].join('\n'))).toMatchObject({ tender: 'cash', cardCharge: null, cardLastFour: null });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 4.00'].join('\n')).tender).toBeNull();
  });

  it('keeps amount, digits and brand together for the one card that paid, whatever else was tendered', () => {
    const r = parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'GIFT CARD 30.00', 'MASTERCARD ****2222 50.00'].join('\n'));
    expect(r).toMatchObject({ cardCharge: 50, cardBrand: 'MASTERCARD', cardLastFour: '2222', tender: 'card' });
  });

  it('leaves several card payments to a person rather than pairing one amount with another card\'s digits', () => {
    const r = parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'VISA 50.00', 'MASTERCARD ****2222 30.00'].join('\n'));
    expect(r).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null, cardBrand: null });
  });

  it('calls a gift-card-only payment something other than a card, and sees a blank tip line', () => {
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 4.00', 'GIFT CARD 4.00'].join('\n')).tender).toBe('other');
    expect(parseReceiptText(['SAMPLE GRILL', '12/19/2026', 'SUBTOTAL 20.00', 'TIP ________', 'TOTAL 20.00', 'VISA ****0099 20.00'].join('\n'))).toMatchObject({ tip: 0, cardCharge: 20 });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'TOTAL 4.00', 'VISA ****0099 4.00'].join('\n')).tip).toBeNull();
  });

  it('keeps a wrapped second card payment apart from the first', () => {
    const r = parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'VISA 50.00', 'MASTERCARD ****2222', 'AMOUNT 30.00'].join('\n'));
    expect(r).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null, cardBrand: null });
  });

  it('does not take digits from a masked gift card line', () => {
    const r = parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'GIFT CARD ****1234 80.00'].join('\n'));
    expect(r).toMatchObject({ tender: 'other', cardLastFour: null, cardCharge: null });
  });

  it('reads a tip line only when labelled as one, not a product named after tips', () => {
    const r = parseReceiptText(['SAMPLE GRILL', '12/19/2026', 'BEEF TIPS 9.99 N', 'TOTAL 9.99', 'VISA ****0099 9.99'].join('\n'));
    expect(r.tip).toBeNull();
    expect(parseReceiptText(['SAMPLE GRILL', '12/19/2026', 'TOTAL 9.99', 'ADD TIP ______'].join('\n')).tip).toBe(0);
  });

  it('groups a wrapped debit payment apart from the card before it, and keeps one payment whose digits wrap onto a second line', () => {
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'VISA 50.00', 'DEBIT ****2222', 'AMOUNT 30.00'].join('\n')))
      .toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 50.00', 'VISA 50.00', 'VISA ****1111'].join('\n')))
      .toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111', cardBrand: 'VISA' });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 50.00', 'VISA 50.00', 'MASTERCARD ****2222'].join('\n')).tender).toBe('split');
  });

  it('keeps a card number printed under a gift card payment out of the bank card clues', () => {
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'GIFT CARD 80.00', 'CARD ****1234'].join('\n')))
      .toMatchObject({ tender: 'other', cardLastFour: null, cardCharge: null });
  });

  it('keeps a generic amount in its own payment block, and does not credit a bank card with the grand total beside a gift card', () => {
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'GIFT CARD 80.00', 'CARD ****1234', 'AMOUNT 80.00'].join('\n')))
      .toMatchObject({ tender: 'other', cardLastFour: null, cardCharge: null });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'VISA ****1111', 'GIFT CARD 30.00'].join('\n')))
      .toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', 'GIFT CARD 30.00', 'VISA ****1111 50.00'].join('\n')))
      .toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
  });

  it('keeps an amount printed on a later line with its own gift or bank payment', () => {
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', ...tender].join('\n'));
    expect(slip('GIFT CARD', 'CARD ****1234', 'AMOUNT 80.00')).toMatchObject({ tender: 'other', cardLastFour: null, cardCharge: null });
    expect(slip('VISA ****1111', 'GIFT CARD', 'AMOUNT 30.00')).toMatchObject({ tender: 'split', cardLastFour: null, cardCharge: null });
    expect(slip('GIFT CARD 30.00', 'DEBIT ****1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
  });

  it('classifies cash and gift payments before reading a generic amount or a continuation line', () => {
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', ...tender].join('\n'));
    expect(slip('CASH', 'AMOUNT 80.00')).toMatchObject({ tender: 'cash', cardLastFour: null, cardCharge: null });
    expect(slip('GIFT CARD 30.00', 'CARD ****1234', 'DEBIT ****1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA ****1111', 'PAID BY GIFT CARD 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
  });

  it('reads a payment label with a "paid by" prefix the same way as the bare label', () => {
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', ...tender].join('\n'));
    expect(slip('PAID BY CASH 80.00')).toMatchObject({ tender: 'cash', cardLastFour: null, cardCharge: null });
    expect(slip('GIFT CARD 30.00', 'PAID BY DEBIT ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA ****1111', 'PAID BY MASTERCARD ****2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
  });

  it('leaves two different card labels before one amount, or with no amount at all, for a person', () => {
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', ...tender].join('\n'));
    expect(slip('PAID BY VISA ****1111', 'PAID BY MASTERCARD ****2222', 'AMOUNT 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('PAID BY VISA ****1111', 'PAID BY MASTERCARD ****2222')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111', 'APPLE PAY', '****1111', 'AMOUNT 30.00')).toMatchObject({ tender: 'card', cardCharge: 30, cardLastFour: '1111' });
  });

  it('checks every card identity in a payment, priced line included, and ignores a labelled loyalty number', () => {
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', ...tender].join('\n'));
    expect(slip('VISA ****1111', 'AMOUNT 30.00 CARD ****2222')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111 50.00 MASTERCARD ****2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111 80.00', 'LOYALTY ACCOUNT ****2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('LOYALTY ACCOUNT ****2222', 'VISA ****1111 80.00')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
  });

  it('cuts a loyalty number from a payment line without losing the payment, and compares single-X card numbers like extracted ones', () => {
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', ...tender].join('\n'));
    expect(slip('CASH 80.00 LOYALTY ACCOUNT ****2222')).toMatchObject({ tender: 'cash', cardCharge: null, cardLastFour: null });
    expect(slip('CASH', 'AMOUNT 80.00 MEMBER ****2222')).toMatchObject({ tender: 'cash', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111 80.00 LOYALTY ACCOUNT ****2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111', cardBrand: 'VISA' });
    expect(slip('REWARDS NO 98765432', 'VISA X1111 80.00', 'APPLE PAY')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111', wallet: 'APPLE PAY' });
    expect(slip('LOYALTY ACCOUNT ****2222')).toMatchObject({ tender: null, cardLastFour: null, cardBrand: null });
    expect(slip('VISA X1111 50.00', 'CARD X2222')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA X1111', 'AMOUNT 30.00 CARD X2222')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA X1111 50.00', 'CARD X1111')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
  });

  it('cuts a whole segmented membership number, and groups priced card rows that name no brand', () => {
    const slip = (...tender: string[]) => parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 4.00 N', 'TOTAL 80.00', ...tender].join('\n'));
    expect(slip('MEMBER ID: 123-****2222')).toMatchObject({ tender: null, cardLastFour: null, cardBrand: null, cardCharge: null });
    expect(slip('VISA ****1111 80.00', 'MEMBER ID: 123-****2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA ****1111 80.00 MEMBER ID: 123-****2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('CARD X1111 50.00', 'CARD X2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('CARD X1111 80.00')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('GIFT CARD 30.00', 'CARD X1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD 80.00', 'CARD ****1234')).toMatchObject({ tender: 'other', cardLastFour: null });
    expect(slip('MEMBER **** 2222')).toMatchObject({ tender: null, cardLastFour: null });
    expect(slip('MEMBER ID: 123 - ****2222')).toMatchObject({ tender: null, cardLastFour: null });
    expect(slip('VISA ****1111 80.00', 'MEMBER **** 2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA ****1111 80.00 MEMBER ID: 123 - ****2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('CASH 80.00 REF #1234')).toMatchObject({ tender: 'cash', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111 80.00 REF #1234')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('GIFT CARD 30.00', 'PAID BY CARD X1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD 80.00', 'AMOUNT 80.00 CARD ****1234')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111', 'AMOUNT 80.00 CARD ****1111')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('MEMBER XXXX 2222')).toMatchObject({ tender: null, cardLastFour: null });
    expect(slip('VISA ****1111 80.00 MEMBER XXXX 2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA ****1111 AUTH 123456 80.00')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA ****1111 AUTH 123456 1250.00')).toMatchObject({ tender: 'card', cardCharge: 1250, cardLastFour: '1111' });
    expect(slip('VISA ****1111', 'AMOUNT 80.00 VISA ****1111')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('GIFT CARD ****1234 80.00', 'AMOUNT 80.00 VISA ****1234')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111 50.00', 'AMOUNT 30.00 MASTERCARD ****2222')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111', 'PAID BY MASTERCARD ****2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(slip('VISA ****1111 AUTH 123456 -1,250.00')).toMatchObject({ cardCharge: -1250, cardLastFour: '1111' });
    expect(slip('VISA ****1111 AUTH -1250.00')).toMatchObject({ cardCharge: -1250, cardLastFour: '1111' });
    expect(slip('VISA ****1111 AUTH 123456 -1250.00')).toMatchObject({ cardCharge: -1250, cardLastFour: '1111' });
    expect(slip('VISA ****1111 MEMBER ID: 123 - ****2222 -80.00')).toMatchObject({ cardCharge: -80, cardLastFour: '1111' });
    expect(slip('VISA ****1111 AUTH - 1250.00')).toMatchObject({ cardCharge: -1250, cardLastFour: '1111' });
    expect(slip('VISA ****1111 AUTH 123456 - 1,250.00')).toMatchObject({ cardCharge: -1250, cardLastFour: '1111' });
    expect(slip('VISA ****1111 80.00', 'AMOUNT 80.00 VISA ****1111')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA ****1111 80.00', 'AMOUNT 80.00 MASTERCARD ****2222')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111 80.00', 'CARD ****1111', 'AMOUNT 80.00')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA ****1111 80.00', 'CARD ****2222', 'AMOUNT 80.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA 40.00', 'PAID BY DEBIT ****2222', 'AMOUNT 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA 40.00', 'DEBIT', 'AMOUNT 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('CREDIT ****1111 40.00', 'PAID BY DEBIT ****1111', 'AMOUNT 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('DEBIT ****1111 40.00', 'PAID BY CREDIT ****1111', 'AMOUNT 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA 80.00', '****1111', 'AMOUNT 80.00')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA 80.00', 'AMOUNT 80.00 ****1111')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA 80.00', 'AMOUNT 80.00 X1111')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('PAID BY CREDIT ****1111', 'PAID BY DEBIT ****1111', 'AMOUNT 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('PAID BY CREDIT ****1111', 'PAID BY DEBIT ****1111')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD 30.00', 'PAID BY CARD X1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('MEMBER 123 X2222')).toMatchObject({ cardLastFour: null });
    expect(slip('MEMBER 123 X 2222')).toMatchObject({ tender: null, cardLastFour: null });
    expect(slip('VISA 80.00', 'AMOUNT 80.00 MEMBER 123 X 2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: null });
    expect(slip('VISA X1111 80.00 MEMBER 123 X 2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('PAID BY CARD X1111', 'PAYMENT BY CARD X2222', 'AMOUNT 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('PAID BY CARD X1111', 'PAYMENT BY CARD X2222')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('PAID BY X1111', 'PAID BY X2222', 'AMOUNT 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('PAID BY CARD X1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD X1111', 'PAYMENT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD 30.00', 'PAID BY CARD X1111', 'PAYMENT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD 80.00', 'PAYMENT 80.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('PAID BY CARD', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(slip('PAID BY CARD', 'PAYMENT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(slip('PAID BY CARD 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(slip('PAID BY CARD 40.00', 'PAID BY CARD X2222 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('PAID BY GIFT CARD 30.00', 'PAID BY CARD 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(slip('VISA CARD 1250.00')).toMatchObject({ tender: 'card', cardCharge: 1250, cardLastFour: null });
    expect(slip('VISA X1111 CARD 1250.00')).toMatchObject({ tender: 'card', cardCharge: 1250, cardLastFour: '1111' });
    expect(slip('CARD X1111 1250.00')).toMatchObject({ tender: 'card', cardCharge: 1250, cardLastFour: '1111' });
    expect(slip('VISA 80.00', 'AMOUNT 80.00 CARD 1250.00')).toMatchObject({ cardLastFour: null });
    expect(slip('PAID BY CARD', 'VISA X1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD', 'CARD 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(slip('PAID BY CARD', 'CARD X1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD', 'VISA X1111 50.00', 'MASTERCARD X2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('PAID BY CARD 50.00', 'X1111')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD 50.00', 'X 1111')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD', 'X1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD 50.00', 'MEMBER 123 X2222')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(slip('GIFT CARD 30.00', 'X1111')).toMatchObject({ tender: 'other', cardLastFour: null });
    expect(slip('CARD X1111,50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA X1111,50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA CARD 1250.00')).toMatchObject({ cardCharge: 1250, cardLastFour: null });
    expect(slip('PAID BY CARD', 'CARD PROCESSING FEE 2.00', 'AMOUNT 52.00')).toMatchObject({ tender: 'card', cardCharge: 52 });
    expect(slip('PAID BY CARD', 'CARD PROCESSING FEE 2.00')).toMatchObject({ tender: 'card', cardCharge: null });
    expect(slip('PAID BY CARD', 'CREDIT CARD SURCHARGE 2.00', 'AMOUNT 52.00')).toMatchObject({ tender: 'card', cardCharge: 52 });
    expect(slip('PAID BY CARD 50.00', 'CARD PROCESSING FEE 2.00', 'X1111')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD 50.00', 'CREDIT CARD SURCHARGE 2.00', 'VISA ****1111')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD', 'PAYMENT PROCESSING FEE 2.00', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50 });
    expect(slip('CASH 80.00 INCLUDES SERVICE CHARGE')).toMatchObject({ tender: 'cash', cardCharge: null, cardLastFour: null });
    expect(slip('CARD PROCESSING FEE ****2222 2.00')).toMatchObject({ cardLastFour: null });
    expect(slip('PAID BY CARD 50.00', 'CARD PROCESSING FEE ****2222 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(slip('GIFT CARD ****1234 30.00', 'CARD ****1234 30.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD ****1234', 'CARD ****1234', 'AMOUNT 30.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD ****1234 30.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD ****1234 30.00', 'CARD ****1234 30.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA ****1111 50.00 INCLUDES SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD', 'AMOUNT 50.00 INCLUDES SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50 });
    expect(slip('PAID BY CARD X1111 50.00 (INCL. SURCHARGE 2.00)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('CASH 80.00 INCLUDES SERVICE CHARGE 2.00')).toMatchObject({ tender: 'cash', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD', 'CARD ****1234', 'AMOUNT 30.00', 'CARD ****1234 30.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD', 'CARD ****1234', 'AMOUNT 30.00', 'CARD ****1234 30.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA 50.00 CARD ****1111 INCLUDES SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD', 'AMOUNT 50.00 CARD ****1111 INCLUDES SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'TOTAL 52.00 INCLUDES SERVICE CHARGE 2.00', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52, cardLastFour: '1111' });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'TOTAL FEES 2.00', 'TOTAL 52.00', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52 });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'TOTAL 52.00 (INCLUDES TAX AND SERVICE CHARGE 2.00)', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52, tax: null });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'TOTAL FEES 2.00', 'AMOUNT DUE 52.00 INCLUDES SERVICE CHARGE 2.00', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52 });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'AMOUNT DUE FEES 2.00', 'VISA ****1111'].join('\n')).total).toBeNull();
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'TOTAL 52.00 (TAX + SERVICE CHARGE 2.00)', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52, tax: null });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'VISA GIFT CARD 30.00', 'AMOUNT DUE 52.00', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52, tender: 'card', cardLastFour: '1111' });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'TOTAL 52.00 (2.00 SERVICE CHARGE INCLUDED)', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52, tax: null });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'TOTAL 52.00 (TAX 1.50 + SERVICE CHARGE 0.50)', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52, tax: null });
    const fixed = (...rows: string[]) => parseReceiptText(['SAMPLE MARKET', '12/19/2026', ...rows].join('\n'));
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 MASTERCARD ****2222 30.00 SERVICE CHARGE 2.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 80.00', 'VISA 50.00 CARD (****1111) 2.00 SERVICE CHARGE')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 80.00', 'CASH', 'AMOUNT 30.00', 'CARD ****1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 80.00', 'CASH', 'AMOUNT 80.00', 'CHANGE 0.00')).toMatchObject({ tender: 'cash', cardCharge: null });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 30.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 80.00', 'TOTAL DUE 0.00')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 30.00')).toMatchObject({ total: null, cardCharge: 50 });
    expect(fixed('TACO 80.00 N', 'CASH 30.00', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 0.00')).toMatchObject({ total: null, cardCharge: 50 });
    expect(fixed('TACO 50.00 N', 'PAID BY VISA ****1111', 'AMOUNT 50.00', 'BALANCE DUE 0.00')).toMatchObject({ cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'VISA SERVICE CHARGE 2.00', 'BALANCE DUE 30.00')).toMatchObject({ cardCharge: 50, total: null });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 30.00', 'AMOUNT DUE 50.00', 'PAID BY MASTERCARD ****2222 50.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TOTAL 80.00', 'CREDIT CARD ****1111 50.00 DEBIT CARD 30.00 SERVICE CHARGE 2.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TACO 50.00 N', 'VISA ****1111 50.00')).toMatchObject({ total: 50, cardCharge: 50 });
    expect(fixed('TOTAL 80.00', 'PAID BY VISA ****1111 50.00 PAYMENT BY CARD 30.00 SERVICE CHARGE 2.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 SERVICE CHARGE 2.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TOTAL 80.00', 'PAID BY VISA ****1111 50.00 PAYMENT WITH CARD 30.00 SERVICE CHARGE 2.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 80.00', 'VISA 50.00 PAID WITH CARD (****1111) SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'CARD ****1111', 'AMOUNT 30.00', 'AMOUNT DUE 50.00', 'PAID BY VISA ****2222 50.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TACO 80.00 N', 'AMOUNT DUE 50.00', 'CARD ****1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111', total: 50 });
    expect(fixed('TACO 50.00 N', 'CARD ****1111', 'AMOUNT 50.00', 'BALANCE DUE 0.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111', total: null });
    expect(fixed('TACO 80.00 N', 'CASH 30.00', 'BALANCE DUE 50.00', 'VISA SERVICE CHARGE 2.00')).toMatchObject({ tender: 'cash', total: null });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'CASH 30.00', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('GIFT CARD 30.00 N', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['GIFT CARD']);
    expect(fixed('TOTAL 50.00', 'VISA ****1111 50.00 2.00 CREDIT CARD SURCHARGE')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('BREAD 50.00 N', 'TOTAL 52.00 2.00 CREDIT CARD SURCHARGE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'ENDING IN 1111', 'AMOUNT 30.00', 'AMOUNT DUE 50.00', 'PAID BY VISA ****2222 50.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'CASH 30.00', 'TOTAL 80.00')).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'CASH 30.00', 'TOTAL 80.00').items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('TACO 80.00 N', 'GIFT CARD ****1234 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'GIFT CARD ****1234 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('BREAD 50.00 N', 'TOTAL 52.00 CREDIT CARD 2.00 SURCHARGE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    expect(fixed('BREAD 50.00 N', 'AMOUNT DUE 52.00 CREDIT CARD 2.00 SURCHARGE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    expect(fixed('TOTAL 50.00', 'VISA ****1111 50.00 CREDIT CARD 2.00 SURCHARGE')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 SERVICE CHARGE 2.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TACO 80.00 N', 'VISA ****1111 30.00', 'PAID BY MASTERCARD ****2222 50.00', 'TOTAL 80.00')).toMatchObject({ total: 80, tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TACO 80.00 N', 'PAID BY GIFT CARD 30.00', 'PAID BY VISA ****1111', 'TOTAL 80.00')).toMatchObject({ total: 80, tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('VISA GIFT CARD 30.00', 'TOTAL 52.00', 'VISA ****1111')).toMatchObject({ total: 52, tender: 'card', cardLastFour: '1111' });
    expect(fixed('TOTAL 80.00', 'ENDING: 1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    // A second price before a trailing surcharge keeps both payments; a brand among the fee's label words does not make the fee a payment.
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 2.00 SURCHARGE')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('BREAD 50.00 N', 'TOTAL 52.00 VISA CREDIT CARD 2.00 SURCHARGE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    expect(fixed('BREAD 50.00 N', 'AMOUNT DUE 52.00 VISA CREDIT CARD 2.00 SURCHARGE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    // A wrapped unbranded heading, or a gift row with a branded continuation, printed before the final total is still a payment.
    expect(fixed('TACO 80.00 N', 'CARD ****1111', 'AMOUNT 30.00', 'PAID BY MASTERCARD ****2222 50.00', 'TOTAL 80.00')).toMatchObject({ total: 80, tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TACO 80.00 N', 'GIFT CARD ****1234 80.00', 'AMOUNT 80.00 VISA ****1234', 'TOTAL 80.00')).toMatchObject({ total: 80, tender: 'other', cardCharge: null, cardLastFour: null });
    // ENDING is a whole word: a spending line is no card number.
    expect(fixed('TOTAL 50.00', 'PAID BY VISA 50.00', 'YTD SPENDING: 1111')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'PAID BY VISA 50.00', 'ENDING IN 1111')).toMatchObject({ cardCharge: 50, cardLastFour: '1111' });
    // A brand before the fee's price names another payment on a payment row, but is part of the fee's name on a total or due row.
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 MASTERCARD 30.00 SURCHARGE WAIVED')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('BREAD 50.00 N', 'TOTAL 52.00 VISA CREDIT CARD ****2222 2.00 SURCHARGE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    expect(fixed('BREAD 50.00 N', 'AMOUNT DUE 52.00 VISA CREDIT CARD ****2222 2.00 SURCHARGE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    // A bare priced card row and an unpriced gift heading before the final total own the payments after them.
    expect(fixed('TACO 80.00 N', 'CARD 30.00', 'PAID BY MASTERCARD ****2222 50.00', 'TOTAL 80.00')).toMatchObject({ total: 80, tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TACO 80.00 N', 'GIFT CARD', 'CARD ****1234', 'AMOUNT 80.00 VISA ****1234', 'TOTAL 80.00')).toMatchObject({ total: 80, tender: 'other', cardCharge: null, cardLastFour: null });
    // A rewards number is no card, before or after the payment, whatever ENDING label it carries.
    expect(fixed('REWARDS ACCOUNT ENDING: 2222', 'TACO 50.00 N', 'TOTAL 50.00', 'VISA ****1111 50.00')).toMatchObject({ total: 50, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 50.00 N', 'TOTAL 50.00', 'VISA 50.00', 'REWARDS ACCOUNT ENDING: 2222')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TACO 50.00 N', 'TOTAL 50.00', 'REWARDS ENDING IN 2222')).toMatchObject({ cardLastFour: null });
    expect(fixed('REWARDS ACCOUNT: ENDING IN 2222', 'TACO 50.00 N', 'TOTAL 50.00', 'VISA ****1111 50.00')).toMatchObject({ total: 50, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 50.00 N', 'TOTAL 50.00', 'VISA 50.00', 'REWARDS ACCOUNT: ENDING IN 2222')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    // A waived fee has no price, so a debit printed before it is a second payment; "PAYMENT PROCESSING" is a fee label, never a tender.
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 SURCHARGE WAIVED')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('BREAD 50.00 N', 'TOTAL 52.00 PAYMENT PROCESSING 2.00 FEE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    expect(fixed('BREAD 50.00 N', 'AMOUNT DUE 52.00 PAYMENT PROCESSING 2.00 FEE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    expect(fixed('TOTAL 50.00', 'VISA ****1111 50.00 PAYMENT PROCESSING 2.00 FEE')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    // A bare card detail under a priced gift row is that gift's; the genuine payment after it still pays its own amount.
    const owned = fixed('TACO 80.00 N', 'GIFT CARD 30.00', 'CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00');
    expect(owned).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(owned.items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('TACO 30.00 N', 'GIFT CARD 30.00', 'CARD 30.00', 'TOTAL 30.00')).toMatchObject({ total: 30, tender: 'other', cardCharge: null, cardLastFour: null });
    // A marked purchase named CARD is an item, never a payment amount; an unmarked bare card row still pays.
    const marked = fixed('CARD 5.00 N', 'BREAD 45.00 N', 'VISA ****1111');
    expect(marked).toMatchObject({ cardCharge: null, cardLastFour: '1111' });
    expect(marked.items.map((i) => i.description)).toEqual(['CARD', 'BREAD']);
    expect(fixed('BREAD 50.00 N', 'TOTAL 50.00', 'CARD 50.00')).toMatchObject({ tender: 'card', cardCharge: 50 });
    // A marked fee row named CARD PROCESSING FEE is a fee, never a purchase.
    expect(fixed('TACO 50.00 N', 'CARD PROCESSING FEE 2.00 N', 'TOTAL 52.00', 'VISA ****1111 52.00').items.map((i) => i.description)).toEqual(['TACO']);
    // A colon after the fee word, a masked card name inside a processing note, a gift authorization line and a wrapped rewards label.
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 DEBIT CARD 30.00 SURCHARGE: WAIVED')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'VISA ****1111 50.00 PAYMENT PROCESSING CARD ****2222 2.00 FEE')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('BREAD 50.00 N', 'AMOUNT DUE 52.00 PAYMENT PROCESSING CARD ****2222 2.00 FEE', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    const authed = fixed('TACO 80.00 N', 'GIFT CARD 30.00', 'AUTH: 418273', 'CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00');
    expect(authed).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(authed.items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('TACO 30.00 N', 'GIFT CARD 30.00', 'AUTH: 418273', 'CARD 30.00', 'TOTAL 30.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    const closingGift = fixed('TACO 30.00 N', 'GIFT CARD 30.00', 'AUTH: 418273', 'CARD 30.00', 'TOTAL DUE 0.00');
    expect(closingGift).toMatchObject({ total: null, tender: 'other', cardCharge: null });
    expect(closingGift.items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('TACO 50.00 N', 'TOTAL 50.00', 'VISA 50.00', 'REWARDS ACCOUNT:', 'ENDING IN 2222')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('REWARDS ACCOUNT:', 'ENDING IN 2222', 'TACO 50.00 N', 'TOTAL 50.00', 'VISA ****1111 50.00')).toMatchObject({ total: 50, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 50.00 N', 'TOTAL 50.00', 'VISA 50.00', 'ENDING IN 1111')).toMatchObject({ cardCharge: 50, cardLastFour: '1111' });
    // A processing note's card is the fee's even when FEE comes before its price, and a standalone note before purchases does not end the items.
    expect(fixed('TOTAL 50.00', 'VISA 50.00 PAYMENT PROCESSING CARD ****2222 FEE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'VISA ****1111 50.00 PAYMENT PROCESSING CARD ****2222 FEE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('BREAD 50.00 N', 'AMOUNT DUE 52.00 PAYMENT PROCESSING CARD ****2222 FEE 2.00', 'VISA ****1111')).toMatchObject({ total: 52, cardCharge: null, cardLastFour: '1111' });
    expect(fixed('PAYMENT PROCESSING CARD ****2222 FEE 2.00', 'BREAD 50.00 N', 'TACO 5.00 N', 'VISA ****1111 55.00').items.map((i) => i.description)).toEqual(['BREAD', 'TACO']);
    // A label that wraps joins only its own bare number: a priced card row after it is a payment, and a rewards label after an authorization number still wraps.
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00', 'AUTH:', 'CARD ****2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TACO 50.00 N', 'TOTAL 50.00', 'VISA 50.00', 'AUTH 418273 REWARDS ACCOUNT:', 'ENDING IN 2222')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    // A fee before a card heading's wrapped amount leaves the heading; a rewards label owns its unpriced ACCOUNT row.
    expect(fixed('TOTAL 80.00', 'VISA ****1111 (PAYMENT PROCESSING FEE 2.00)', 'AMOUNT 50.00')).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 50.00', 'VISA 50.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'VISA 50.00', 'REWARDS:', 'CARD ****2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null });
    const giftDigits = fixed('TACO 30.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00 CARD ****1234', 'TOTAL 30.00');
    expect(giftDigits).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(fixed('TACO 80.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00 CARD ****1234', 'PAID BY VISA ****1111 50.00', 'TOTAL 80.00').items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'AMOUNT DUE 50.00', 'CARD ****1111 50.00').items.map((i) => i.description)).toEqual(['BREAD', 'GIFT CARD HOLDER']);
    // A clear card heading before an explicit fee note stays, digits or not; a rewards label never swallows a card whose price is on the AMOUNT row below it.
    expect(fixed('TOTAL 80.00', 'VISA (PAYMENT PROCESSING FEE 2.00)', 'AMOUNT 50.00')).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 (SERVICE CHARGE 2.00)', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00', 'REWARDS:', 'CARD ****2222', 'AMOUNT 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'VISA 50.00', 'FUEL SAVER:', 'ACCOUNT ENDING IN 2222')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    // A payment heading before any parenthesized note stays whatever its brand, and the note's own price is never the payment's.
    expect(fixed('TOTAL 80.00', 'PAID BY CARD (SERVICE CHARGE 2.00)', 'AMOUNT 50.00')).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 (2.00 SERVICE CHARGE INCLUDED)', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    // A rewards label owns nothing when a card row below it has its price on an AMOUNT row, past an authorization line or not.
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00', 'REWARDS:', 'CARD ****2222', 'AUTH: 418273', 'AMOUNT 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 30.00')).toMatchObject({ tender: 'split', cardCharge: null });
    // A gift settled to a zero balance owns the unlabeled details after it, and a footer never turns an explicit gift payment into a purchase.
    for (const rest of [['CARD 30.00'], ['AMOUNT 30.00 CARD ****1234']]) {
      const zeroDue = fixed('TACO 30.00 N', 'GIFT CARD 30.00', 'TOTAL DUE 0.00', ...rest);
      expect(zeroDue).toMatchObject({ total: null, tender: 'other', cardCharge: null, cardLastFour: null });
      expect(zeroDue.items.map((i) => i.description)).toEqual(['TACO']);
    }
    expect(fixed('TOTAL 30.00', 'PAID BY GIFT CARD ****1234 30.00 (CARD HOLDER COPY)')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 30.00', 'GIFT CARD ****1234 30.00 (CARD HOLDER COPY)')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 30.00', 'PAID BY GIFT CARD COPY HOLDER 30.00')).toMatchObject({ tender: 'other', cardCharge: null });
    expect(fixed('BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'AMOUNT DUE 50.00', 'VISA ****1111 50.00').items.map((i) => i.description)).toEqual(['BREAD', 'GIFT CARD HOLDER']);
    // Only the fee note goes: a price or mask after its closing parenthesis stays the payment's, and a due row never makes a rewards account a card clue.
    expect(fixed('TOTAL 80.00', 'VISA ****1111 (2.00 SERVICE CHARGE INCLUDED) 50.00')).toMatchObject({ total: 80, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 80.00', 'VISA (SERVICE CHARGE 2.00) ****1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 50.00', 'VISA 50.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT DUE 0.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    // A note that closes after the price leaves the mask or second payment behind it; a gift or store-credit balance footer is no tender, price or card of the Visa payment.
    expect(fixed('TOTAL 50.00', 'VISA 50.00 (SERVICE CHARGE 2.00) ****1111')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 (SERVICE CHARGE 2.00) MASTERCARD ****2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'VISA 50.00 (GIFT CARD BALANCE ****2222)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'PAID BY VISA ****1111 50.00 (STORE CREDIT BALANCE 18.00)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 50.00', 'PAID BY VISA ****1111 50.00 GIFT CARD BALANCE 18.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    // A due row ends the rewards look-ahead, and a row naming its own payment is not the rewards card's price.
    expect(fixed('TOTAL 50.00', 'VISA 50.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'TOTAL DUE 0.00', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'PAYMENT BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    // A closed note takes a mask inside it even at the row's end; a repeated amount after a rewards account is the payment's price again; a balance note ends at its own text.
    expect(fixed('TOTAL 50.00', 'VISA 50.00 (CARD ****2222 SERVICE CHARGE 2.00)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'VISA 50.00 (VISA ****1111)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 50.00', 'VISA 50.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00', 'REWARDS:', 'CARD ****2222', 'AUTH: 418273', 'AMOUNT 30.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 GIFT CARD BALANCE 18.00 MASTERCARD ****2222 30.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TOTAL 50.00', 'PAID BY VISA (STORE CREDIT BALANCE 18.00) ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    // A note's nested mask goes with it; a distinct CARD heading stays a payment at an equal price and past authorization text; a balance note takes its own mask and leaves a wrapped price to the heading.
    expect(fixed('TOTAL 50.00', 'VISA 50.00 (CARD (****2222) SERVICE CHARGE 2.00)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 100.00', 'VISA ****1111 50.00', 'REWARDS:', 'CARD ****2222', 'AUTH: 418273', 'AMOUNT 50.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'VISA 50.00', 'AUTH: 418273', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'VISA 50.00 GIFT CARD BALANCE 18.00 (****2222)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 50.00', 'PAID BY VISA (STORE CREDIT BALANCE 18.00)', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    // A note with no closing parenthesis still takes its nested mask; status text beside an authorization number or a fee row never exposes a rewards account; an unprefixed card heading and a nested balance note keep the payment's own price and digits.
    expect(fixed('TOTAL 50.00', 'VISA 50.00 (CARD (****2222) SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    expect(fixed('TOTAL 55.00', 'VISA 55.00', 'AUTH: 418273 APPROVED', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 55.00')).toMatchObject({ tender: 'card', cardCharge: 55, cardLastFour: null });
    expect(fixed('TOTAL 55.00', 'VISA 55.00', 'SERVICE FEE 2.00', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 55.00')).toMatchObject({ tender: 'card', cardCharge: 55, cardLastFour: null });
    expect(fixed('TOTAL 100.00', 'VISA ****1111 50.00', 'REWARDS:', 'CARD ****2222', 'AUTH: 418273 APPROVED', 'AMOUNT 50.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TOTAL 80.00', 'VISA ****1111 (STORE CREDIT BALANCE 18.00)', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TOTAL 50.00', 'VISA 50.00 (GIFT CARD BALANCE 18.00 (USD) ****2222)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: null });
    // A gift's heading and its wrapped price are owned together, a same-card detail after a closing zero stays with its bank payment, and an unmarked purchase named like a payment stays an item.
    expect(fixed('TACO 100.00 N', 'VISA ****1111 30.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234', 'AMOUNT 50.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TACO 30.00 N', 'GIFT CARD ****1234 30.00', 'TOTAL DUE 0.00', 'CARD ****1234', 'AMOUNT 30.00')).toMatchObject({ tender: 'other', cardCharge: null });
    expect(fixed('VISA ****1111 50.00', 'TOTAL DUE 0.00', 'ENDING IN 1111')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('GIFT CARD 20.00', 'CHARGE CABLE 29.00', 'VISA ****1111 49.00', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['GIFT CARD', 'CHARGE CABLE']);
    // Authorization or fee text between a gift's heading and its wrapped price, or cash before a separately priced CARD row, leaves the slip split.
    for (const between of [['AUTH: 418273 APPROVED'], ['SERVICE FEE 2.00']]) {
      expect(fixed('TACO 100.00 N', 'VISA ****1111 36.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234', ...between, 'AMOUNT 44.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    }
    expect(fixed('TACO 100.00 N', 'VISA ****1111 30.00', 'CASH 20.00', 'TOTAL DUE 0.00', 'CARD 50.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TOTAL 62.00', 'VISA 62.00', 'AUTH: 418273 VISA APPROVED', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 62.00')).toMatchObject({ tender: 'card', cardCharge: 62, cardLastFour: null });
    expect(fixed('TOTAL 69.00', 'VISA 69.00 (YOUR GIFT CARD BALANCE 18.00 (USD) ****2222)')).toMatchObject({ tender: 'card', cardCharge: 69, cardLastFour: null });
    expect(fixed('GIFT CARD 20.00', 'CHARGE 6 SPEAKER 129.00', 'VISA ****1111 149.00', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['GIFT CARD', 'CHARGE 6 SPEAKER']);
    // Cash printed on a card's own row is a second payment; a bare balance note with IS is cut with its price; an authorization row with a card-type word is status, not a second payment.
    expect(fixed('TOTAL 104.00', 'VISA ****1111 74.00 CASH 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 74.00', 'VISA ****1111 74.00 YOUR GIFT CARD BALANCE IS $18.00')).toMatchObject({ tender: 'card', cardCharge: 74, cardLastFour: '1111' });
    expect(fixed('TOTAL 75.00', 'VISA 75.00', 'AUTH: 418273 VISA CREDIT APPROVED', 'REWARDS:', 'ACCOUNT ENDING IN 2222', 'AMOUNT 75.00')).toMatchObject({ tender: 'card', cardCharge: 75, cardLastFour: null });
    // A cash amount stays visible through a fee note; cash back is change, not a payment or the card's price; authorization status lends no brand.
    expect(fixed('TOTAL 106.00', 'VISA ****1111 74.00 CASH 30.00 SERVICE CHARGE 2.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(fixed('TOTAL 84.00', 'DEBIT ****1111 84.00 CASH BACK 10.00')).toMatchObject({ tender: 'card', cardCharge: 84, cardLastFour: '1111' });
    expect(fixed('TACO 20.00 N', 'TOTAL 20.00', 'AUTH: 418273 VISA CREDIT APPROVED')).toMatchObject({ tender: null, cardBrand: null });
    // A settled gift reads only its own details: another card's wrapped heading or a different price on its mask is a second payment.
    for (const rows of [['CARD ****2222', 'AMOUNT 50.00'], ['CARD ****1234 50.00']]) {
      const wrapped = fixed('TACO 100.00 N', 'VISA ****1111 30.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', ...rows);
      expect(wrapped).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
      expect(wrapped.items.map((i) => i.description)).toEqual(['TACO']);
    }
    // A purchase whose name starts with a payment word is still a purchase, and unpriced payment status text is not one.
    expect(fixed('GIFT CARD 20.00', 'CHARGE CABLE 30.00 N', 'VISA ****1111 50.00', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['GIFT CARD', 'CHARGE CABLE']);
    expect(fixed('TACO 80.00 N', 'GIFT CARD 30.00', 'VISA ****1111 50.00', 'APPROVED', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['TACO']);
    // A gift's details are its own only when mask and price fit it, and a closing zero never turns a purchased gift card before another item into a payment.
    const distinct = fixed('TACO 100.00 N', 'VISA ****1111 30.00', 'GIFT CARD ****1234 20.00', 'TOTAL DUE 0.00', 'CARD ****1234 20.00', 'CARD ****2222 50.00');
    expect(distinct).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(distinct.items.map((i) => i.description)).toEqual(['TACO']);
    const boughtGift = fixed('GIFT CARD 20.00', 'TACO 30.00 N', 'VISA ****1111 50.00', 'TOTAL DUE 0.00');
    expect(boughtGift).toMatchObject({ total: null, tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(boughtGift.items.map((i) => i.description)).toEqual(['GIFT CARD', 'TACO']);
    // A gift owns only what follows it when nothing bank-paid comes between it and the zero due: the second bank payment after a Visa stays visible.
    const afterVisa = fixed('TACO 100.00 N', 'GIFT CARD 20.00', 'VISA ****1111 30.00', 'TOTAL DUE 0.00', 'CARD ****2222 50.00');
    expect(afterVisa).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(afterVisa.items.map((i) => i.description)).toEqual(['TACO']);
    // A closing zero keeps a gift's first-seen mask or wrapped price with the gift in every scan; a merchandise word after a parenthesis still marks a purchase, and a footer never makes a Visa payment a gift.
    for (const rows of [['GIFT CARD 30.00', 'TOTAL DUE 0.00', 'CARD ****1234 30.00'], ['GIFT CARD', 'AMOUNT 30.00', 'TOTAL DUE 0.00', 'AMOUNT 30.00 CARD ****1234']]) {
      const closing = fixed('TACO 30.00 N', ...rows);
      expect(closing).toMatchObject({ total: null, tender: 'other', cardCharge: null, cardLastFour: null });
      expect(closing.items.map((i) => i.description)).toEqual(['TACO']);
    }
    const holiday = fixed('BREAD 45.00 N', 'GIFT CARD (HOLIDAY) HOLDER 5.00', 'CARD ****1111', 'AMOUNT 50.00', 'TOTAL 50.00');
    expect(holiday).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(holiday.items.map((i) => i.description)).toEqual(['BREAD', 'GIFT CARD (HOLIDAY) HOLDER']);
    expect(fixed('TOTAL 50.00', 'PAID BY VISA ****1111 50.00 (GIFT CARD HOLDER DISCOUNT)')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    // A repeated gift mask after a zero due row is the gift's detail; a purchased holder is no gift payment even with an unbranded card below it.
    const repeated = fixed('TACO 30.00 N', 'GIFT CARD ****1234 30.00', 'TOTAL DUE 0.00', 'CARD ****1234 30.00');
    expect(repeated).toMatchObject({ total: null, tender: 'other', cardCharge: null, cardLastFour: null });
    expect(repeated.items.map((i) => i.description)).toEqual(['TACO']);
    const heldCard = fixed('BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'CARD ****1111', 'AMOUNT 50.00', 'TOTAL 50.00');
    expect(heldCard).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(heldCard.items.map((i) => i.description)).toEqual(['BREAD', 'GIFT CARD HOLDER']);
    // A gift's amount row keeps the detail after it with the gift; a separately named card after an opening due is no gift detail.
    expect(fixed('TACO 30.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00', 'CARD 30.00', 'TOTAL 30.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    const closingAmount = fixed('TACO 30.00 N', 'GIFT CARD 30.00', 'AMOUNT 30.00', 'CARD 30.00', 'TOTAL DUE 0.00');
    expect(closingAmount).toMatchObject({ total: null, tender: 'other' });
    expect(closingAmount.items.map((i) => i.description)).toEqual(['TACO']);
    const holder = fixed('BREAD 45.00 N', 'GIFT CARD HOLDER 5.00', 'AMOUNT DUE 50.00', 'VISA ****1111 50.00');
    expect(holder).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(holder.items.map((i) => i.description)).toEqual(['BREAD', 'GIFT CARD HOLDER']);
    expect(fixed('TACO 80.00 N', 'PAID BY GIFT CARD 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('TACO 80.00 N', 'PAID BY STORE CREDIT 30.00', 'PAID BY VISA ****1111 50.00', 'TOTAL DUE 0.00').items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('TOTAL 80.00', 'VISA ****1111 50.00 PAYMENT PROCESSING FEE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'PAID BY CARD 30.00', 'AMOUNT DUE 50.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TACO 80.00 N', 'CARD 30.00', 'AMOUNT DUE 50.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(fixed('TACO 80.00 N', 'SERVICE CHARGE 2.00', 'PAID BY VISA ****1111', 'AMOUNT DUE 50.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111', 'TACO 20.00 N', 'AMOUNT DUE 50.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(fixed('TACO 80.00 N', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 30.00', 'VISA SERVICE CHARGE 2.00')).toMatchObject({ total: null, cardCharge: 50 });
    expect(fixed('TACO 80.00 N', 'CASH 30.00', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 0.00').items.map((i) => i.description)).toEqual(['TACO']);
    expect(fixed('GIFT CARD 30.00 N', 'AMOUNT DUE 52.00', 'VISA ****1111').items.map((i) => i.description)).toEqual(['GIFT CARD']);
    expect(fixed('TACO 80.00 N', 'CASH 30.00', 'PAID BY VISA ****1111', 'AMOUNT DUE 50.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 80.00 N', 'CASH 30.00', 'PAID BY VISA ****1111 50.00', 'BALANCE DUE 0.00'].join('\n'))).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(parseReceiptText(['SAMPLE MARKET', '12/19/2026', 'BREAD 50.00 N', 'AMOUNT DUE 52.00 INCLUDES SERVICE CHARGE 2.00', 'VISA ****1111'].join('\n'))).toMatchObject({ total: 52 });
    expect(slip('GIFT CARD', 'AMOUNT 30.00 CARD ****1234', 'CARD ****1234 30.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD', 'AMOUNT 30.00 CARD ****1234', 'CARD ****1234 30.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA 50.00 CARD (****1111) SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD', 'AMOUNT 50.00 CARD (****1111) SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD', 'CARD ****1234 30.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD', 'CARD ****1234 30.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD 30.00', 'CARD X1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA 50.00 WITH CARD (****1111) SERVICE CHARGE 2.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('CASH', 'CARD ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('CASH', 'AMOUNT 80.00')).toMatchObject({ tender: 'cash', cardCharge: null, cardLastFour: null });
    expect(slip('CASH 30.00', 'CARD ****1111', 'AMOUNT 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD 30.00', 'CARD 30.00')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('CARD 30.00 GIFT CARD')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD 30.00', 'CARD 30.00', 'PAID BY VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('PAID BY CARD', 'CARD 50.00', 'CARD 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('CARD 50.00', 'CARD 30.00')).toMatchObject({ tender: 'split', cardCharge: null });
    expect(slip('VISA X1111,1250.00')).toMatchObject({ tender: 'card', cardCharge: 1250, cardLastFour: '1111' });
    expect(slip('CARD X1111,1250.00')).toMatchObject({ tender: 'card', cardCharge: 1250, cardLastFour: '1111' });
    expect(slip('VISA X1111,250.00')).toMatchObject({ tender: 'card', cardCharge: 250, cardLastFour: '1111' });
    expect(slip('CARD X1111,250.00')).toMatchObject({ tender: 'card', cardCharge: 250, cardLastFour: '1111' });
    expect(slip('VISA ****1111,50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('VISA X1111 1,250.00')).toMatchObject({ tender: 'card', cardCharge: 1250, cardLastFour: '1111' });
    expect(slip('VISA CARD 1,250.00')).toMatchObject({ cardCharge: 1250, cardLastFour: null });
    expect(slip('VISA 80.00', 'AMOUNT 80.00 MEMBER 123 X2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: null });
    expect(slip('VISA X1111 80.00 MEMBER 123 X2222')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA 40.00', 'PAID BY CARD ****2222', 'AMOUNT 40.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('CREDIT ****1111 40.00', 'PAID BY DEBIT ****1111')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('VISA ****1111 80.00', 'CREDIT CARD ****1111', 'AMOUNT 80.00')).toMatchObject({ tender: 'card', cardCharge: 80, cardLastFour: '1111' });
    expect(slip('VISA 80.00', '****1111', '****2222', 'AMOUNT 80.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('PAID CASH 80.00')).toMatchObject({ tender: 'cash', cardCharge: null, cardLastFour: null });
    expect(slip('CASH', 'AMOUNT 80.00')).toMatchObject({ tender: 'cash', cardCharge: null });
    expect(slip('VISA ****1111', 'PAID CASH 30.00')).toMatchObject({ tender: 'split', cardCharge: null, cardLastFour: null });
    expect(slip('GIFT CARD 30.00', 'PAID VISA ****1111 50.00')).toMatchObject({ tender: 'card', cardCharge: 50, cardLastFour: '1111' });
    expect(slip('GIFT CARD ****1234 80.00', 'PAID 80.00 VISA ****1234')).toMatchObject({ tender: 'other', cardCharge: null, cardLastFour: null });
  });

});


describe('parseReceiptText card rows and tax rows (LEDG-119 fixes)', () => {
  const slip = (...rows: string[]) => ['CORNER CAFE', '1/1/2026', 'SUBTOTAL 10.00', 'TOTAL 10.00', ...rows].join('\n');

  it('never takes a masked merchant or terminal id as a card, so one mobile payment stays one card payment', () => {
    const r = parseReceiptText(slip('AMEX MOBILE 10.00', 'AUTH: 123456', 'MID: ******4521 TID: ****0192'));
    expect(r.tender).toBe('card');
    expect(r.cardBrand).toBe('AMEX');
    expect(r.cardCharge).toBe(10);
    expect(r.cardLastFour).toBeNull();
    const merchant = parseReceiptText(slip('VISA ****4821 10.00', 'MERCHANT ID: XXXXXXXX4521', 'TERMINAL ID: ****0192'));
    expect(merchant.cardLastFour).toBe('4821');
    expect(merchant.tender).toBe('card');
  });

  it.each([
    ['brand then bare digits', 'VISA 4821 10.00'],
    ['dashed mask', 'CARD XXXX-XXXX-XXXX-4821 10.00'],
    ['dashed mask after a brand', 'VISA XXXX-XXXX-XXXX-4821 10.00'],
    ['asterisks read as letters', 'VISA kkkk 4821 10.00'],
  ])('reads card digits from %s', (_name, row) => {
    expect(parseReceiptText(slip(row)).cardLastFour).toBe('4821');
  });

  it('does not read a price, phone number or year beside a brand as card digits', () => {
    expect(parseReceiptText(slip('VISA 10.00', 'CALL 1-800-555-1234')).cardLastFour).toBeNull();
    expect(parseReceiptText(slip('VISA 1250.00')).cardLastFour).toBeNull();
    expect(parseReceiptText(slip('VISA 10.00', 'TEL 555 1234')).cardLastFour).toBeNull();
  });

  it.each([
    ['a rate with a leading-decimal amount', 'TAX 8.75% .96'],
    ['Taxes', 'Taxes .96'],
    ['TAX1', 'TAX1 .96'],
    ['TX', 'TX .96'],
    ['a rate on one row, the amount on the next', 'TAX 8.75%\n.96'],
    ['a rate with a leading-zero amount', 'SALES TAX 8.75% 0.96'],
  ])('reads tax from %s, never the rate', (_name, rows) => {
    expect(parseReceiptText(['CORNER CAFE', '1/1/2026', 'SUBTOTAL 10.00', rows, 'TOTAL 10.96'].join('\n')).tax).toBe(0.96);
  });

  it('keeps a leading-decimal price on a non-tax row out of the tax', () => {
    const r = parseReceiptText(['CORNER CAFE', '1/1/2026', 'COFFEE .96', 'SUBTOTAL 10.00', 'TAX 0.00', 'TOTAL 10.00'].join('\n'));
    expect(r.tax).toBe(0);
    expect(r.items.map((i) => i.amount)).not.toContain(0.96);
  });
});
