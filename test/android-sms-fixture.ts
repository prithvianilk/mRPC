import assert from "node:assert/strict";
import type { MobilePhone } from "mrpc";

const fixtures = [
  // Sender from https://www.hdfc.bank.in/h-security and wording adapted from
  // https://gist.github.com/bhaavanmerchant/1fddaf8ed87708142b38 with dummy transaction details.
  { address: "HDFCBK", title: "dfcb", desc: "txn of inr", body: "OTP is 104231 for the txn of INR 99.00 at Demo Store on your card ending 0000. Valid till 12:05. Keep this code private." },
  // Canadian wallet verification short code and separately reported UK wording for Apple Pay.
  // https://www.americanexpress.com/ca/en/customer-service/digital/sms.html
  // https://www.reddit.com/r/AmexUK/comments/zf5bkd/amex_scam/
  { address: "764564", title: "6456", desc: "add your amex card", body: "Your one-time verification code to add your Amex Card to Apple Pay is 268512. Enter it when prompted." },
  // Amazon account OTP sender and wording observed in Fig. 4. The code is synthetic.
  // https://sit.sinhgad.edu/media/569828/ieee_tkd_22_sovenier.pdf#page=131
  { address: "57575022", title: "57502", desc: "your amazon otp", body: "390714 is your Amazon OTP. Do not share it with anyone." }
];

export const smsBatchFilter = { desc: " is " };

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const stringBinding = (column: string, value: string) => shellQuote(`${column}:s:${value.replaceAll("\\", "\\\\").replaceAll(":", "\\:")}`);

export function seedSmsFixtures(adb: (...args: string[]) => string) {
  // Seed the real inbox so branded sender IDs don't depend on emulator modem delivery.
  adb("shell", "cmd", "appops", "set", "com.android.shell", "WRITE_SMS", "allow");
  try {
    for (const { address, body } of fixtures) {
      adb("shell", "content", "insert", "--uri", "content://sms/inbox",
        "--bind", stringBinding("address", address), "--bind", stringBinding("body", body),
        "--bind", `date:l:${Date.now()}`);
    }
  } finally {
    adb("shell", "cmd", "appops", "set", "com.android.shell", "WRITE_SMS", "default");
  }
  const inbox = adb("shell", "content", "query", "--uri", "content://sms/inbox", "--projection", "address:body:type:date");
  for (const { address, body } of fixtures) {
    assert.ok(inbox.includes(`address=${address}, body=${body}, type=1`), `Missing synthetic inbox row for ${address}`);
  }
}

export async function assertSmsSearch(phone: MobilePhone) {
  const all = await phone.searchMessages(smsBatchFilter);
  assert.equal(all.length, fixtures.length, "Search must return all three synthetic messages");

  for (const { address, title, desc, body } of fixtures) {
    const expected = { address, body };
    for (const filters of [{ title }, { desc }, { title, desc }]) {
      const matches = await phone.searchMessages(filters);
      assert.deepEqual(matches.map(({ address, body }) => ({ address, body })), [expected]);
      assert.ok(matches[0].timestamp > 0);
    }
  }
  assert.deepEqual(await phone.searchMessages({ title: "hdfc", desc: "your amazon otp" }), []);
  for (const desc of ["%", "_"]) {
    assert.deepEqual(await phone.searchMessages({ desc }), []);
  }
  console.log("SMS E2E passed: HDFC, American Express, and Amazon account sender/body filters returned all three complete test messages.");
}
