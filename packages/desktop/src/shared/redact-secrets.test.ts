import { describe, expect, test } from "bun:test";
import { redactSecrets as fromMain } from "../main/redact-secrets.js";
import { redactSecrets, redactText } from "./redact-secrets.js";

const MASK = "[REDACTED]";
// Built at run time, so no complete credential-shaped literal sits in the source.
const fakeGitHub = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const fakeAws = "AKIA" + "ABCDEFGHIJKLMNOP";
const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "c2lnbmF0dXJlLXRlc3Q"].join(".");

describe("redactText", () => {
  test("masks a whole Authorization value, whatever its scheme", () => {
    for (const [text, secret] of [
      [`curl -H "Authorization: Bearer abcdefghijklmnop1234" https://api.test/v1`, "abcd"],
      ["authorization=Bearer abcdefghijklmnop1234", "abcd"],
      ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcj"],
      [`curl -H "Authorization: token ${fakeGitHub}" https://api.test`, "A1b2"],
    ] as const) {
      const out = redactText(text);
      expect(out).toContain(MASK);
      expect(out).not.toContain(secret);
    }
    expect(redactText(`curl -H "Authorization: Bearer abcdefghijklmnop1234" -s`)).toBe(
      `curl -H "Authorization: ${MASK}" -s`,
    );
    expect(redactText("Bearer abcdefghijklmnop1234")).toBe(`Bearer ${MASK}`);
  });

  test("masks the password in a URL's user:password@", () => {
    expect(redactText("psql postgres://app:hunter2hunter2@db.example.test/prod")).toBe(
      `psql postgres://app:${MASK}@db.example.test/prod`,
    );
    expect(redactText("redis://:s3cret@cache:6379/0")).toBe(`redis://:${MASK}@cache:6379/0`);
    // The authority ends at its last "@", so a password holding one is masked whole.
    expect(redactText("https://me:p@ss@host.test/x")).toBe(`https://me:${MASK}@host.test/x`);
    // No password, or only a port, leaves the URL as it is.
    for (const text of [
      "https://user@example.test/a",
      "http://localhost:8080/a@b",
      "git clone git@github.com:org/repo.git",
    ])
      expect(redactText(text)).toBe(text);
  });

  test("masks a secret-named JSON value, also when the text ends inside it", () => {
    expect(redactText('{"password": "FAKE-hunter2-correct-')).toBe(`{"password": "${MASK}"`);
    expect(redactText('{"api_key":"FAKE-abc')).toBe(`{"api_key":"${MASK}"`);
    // A value that closes is masked as before and the rest is kept.
    expect(redactText('{"password": "FAKE-hunter2", "user": "bob"}')).toBe(
      `{"password": "${MASK}", "user": "bob"}`,
    );
    expect(redactText('{"user": "bob", "mode": "fast')).toBe('{"user": "bob", "mode": "fast');
  });

  test("masks JSON Web Tokens, AWS access key ids and private key blocks", () => {
    expect(redactText(`echo ${fakeJwt} | jwt decode`)).toBe(`echo ${MASK} | jwt decode`);
    expect(redactText(`aws configure set aws_access_key_id ${fakeAws}`)).toBe(
      `aws configure set aws_access_key_id ${MASK}`,
    );
    expect(redactText(`id ${"ASIA" + "QRSTUVWXYZ234567"} done`)).toBe(`id ${MASK} done`);
    const begin = "-----BEGIN RSA PRIVATE KEY-----";
    const end = "-----END RSA PRIVATE KEY-----";
    const body = "MIIEowIBAAKCAQEAfakefakefake\nZmFrZWZha2VmYWtl";
    expect(redactText(`cat > id_rsa <<EOF\n${begin}\n${body}\n${end}\nEOF`)).toBe(
      `cat > id_rsa <<EOF\n${begin}${MASK}${end}\nEOF`,
    );
    // Cut before its end line, the block is masked to the end of the text.
    expect(redactText(`printf '%s' '${begin}\n${body}`)).toBe(`printf '%s' '${begin}${MASK}`);
    expect(redactText("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaA")).toBe(
      `-----BEGIN OPENSSH PRIVATE KEY-----${MASK}`,
    );
    // A public key or certificate is not a secret.
    const cert = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
    expect(redactText(cert)).toBe(cert);
    // Lookalikes are left alone.
    for (const text of ["eyJ alone", "AKIA too short", "eyJabc.only-two"])
      expect(redactText(text)).toBe(text);
  });

  test("masks a MySQL or MariaDB client's -p<password>", () => {
    expect(redactText(`mysql -u root -pS3cretPassw0rd -e "select 1"`)).toBe(
      `mysql -u root -p${MASK} -e "select 1"`,
    );
    expect(redactText("mysqldump -uroot -p'two words' db > db.sql")).toBe(
      `mysqldump -uroot -p${MASK} db > db.sql`,
    );
    expect(redactText("mariadb-dump -h db -pS3cret db")).toBe(`mariadb-dump -h db -p${MASK} db`);
    // -p alone prompts; -P is the port; another command's -p is not a password.
    for (const text of [
      "mysql -u root -p -P 3306",
      "mysql -u root -P3306",
      "mkdir -p build && mysql -u root",
    ])
      expect(redactText(text)).toBe(text);
  });
});

describe("redactSecrets", () => {
  test("Main's path is the same function", () => {
    expect(fromMain).toBe(redactSecrets);
  });

  test("scrubs string values with the same rules", () => {
    expect(redactSecrets({ raw: '{"password": "FAKE-cut-off', ok: 1 })).toEqual({
      raw: `{"password": "${MASK}"`,
      ok: 1,
    });
  });
});
