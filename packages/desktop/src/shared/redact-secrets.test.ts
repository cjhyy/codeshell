import { describe, expect, test } from "bun:test";
import { redactSecrets as fromMain } from "../main/redact-secrets.js";
import { redactSecrets, redactText } from "./redact-secrets.js";

const MASK = "[REDACTED]";
// Built at run time, so no complete credential-shaped literal sits in the source.
const fakeGitHub = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const fakeAws = "AKIA" + "ABCDEFGHIJKLMNOP";
const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "c2lnbmF0dXJlLXRlc3Q"].join(".");
const fakeSecret = "FAKE-hunter2-correct-horse";

/** Each text masks to `masked`, and cut inside its secret, to the same up to the closing quote. */
function masksWholeOrCut(cases: ReadonlyArray<readonly [string, string]>) {
  for (const [text, masked] of cases) {
    expect(redactText(text)).toBe(masked);
    const cut = text.slice(0, text.indexOf(fakeSecret) + 10);
    expect(redactText(cut)).toBe(masked.slice(0, masked.indexOf(MASK) + MASK.length + 1));
  }
}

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

  test("masks single-quoted keys and values, whole or cut off", () => {
    masksWholeOrCut([
      [`{'password': '${fakeSecret}'}`, `{'password': '${MASK}'}`],
      [`{"api_key": '${fakeSecret}'}`, `{"api_key": '${MASK}'}`],
      [`password: '${fakeSecret}'`, `password: '${MASK}'`],
      [`PASSWORD='${fakeSecret}' ./deploy.sh`, `PASSWORD='${MASK}' ./deploy.sh`],
      [`connect(host='db', password='${fakeSecret}')`, `connect(host='db', password='${MASK}')`],
      // A quoted value is masked whole, spaces and all.
      [`export TOKEN="two words ${fakeSecret}"`, `export TOKEN="${MASK}"`],
    ]);
  });

  test("masks keys and values in curly or full-width quotes", () => {
    masksWholeOrCut([
      [`“password”：“${fakeSecret}”`, `“password”：“${MASK}”`],
      [`{“api_key”: “${fakeSecret}”}`, `{“api_key”: “${MASK}”}`],
      [`＂token＂：＂${fakeSecret}＂`, `＂token＂：＂${MASK}＂`],
      [`password：“${fakeSecret}”`, `password：“${MASK}”`],
      [`password: “${fakeSecret}”`, `password: “${MASK}”`],
      [`PASSWORD=＂${fakeSecret}＂`, `PASSWORD=＂${MASK}＂`],
      // A full-width colon before a value in ordinary quotes.
      [`password："${fakeSecret}"`, `password："${MASK}"`],
      [`"token"："${fakeSecret}"`, `"token"："${MASK}"`],
    ]);
  });

  test("masks a value after Ruby's or PHP's =>, but not an expression", () => {
    masksWholeOrCut([
      [`{"password" => "${fakeSecret}"}`, `{"password" => "${MASK}"}`],
      [`['api_key' => '${fakeSecret}']`, `['api_key' => '${MASK}']`],
      [`{:password => "${fakeSecret}"}`, `{:password => "${MASK}"}`],
      [`token => '${fakeSecret}'`, `token => '${MASK}'`],
    ]);
    for (const text of [
      'password => ENV["DB_PASSWORD"]',
      "'password' => $password,",
      "max_tokens => 1024",
    ])
      expect(redactText(text)).toBe(text);
  });

  test("masks a list under a secret key whole, across lines, also when cut off", () => {
    masksWholeOrCut([
      [`{"tokens": ["${fakeSecret}"]}`, `{"tokens": [${MASK}]}`],
      [`api_keys: ['${fakeSecret}', 'b']`, `api_keys: [${MASK}]`],
      [`API_KEYS=["${fakeSecret}"] ./run.sh`, `API_KEYS=[${MASK}] ./run.sh`],
      [`tokens: [${fakeSecret}, other]`, `tokens: [${MASK}]`],
      [`['passwords' => ['${fakeSecret}']]`, `['passwords' => [${MASK}]]`],
    ]);
    // Items on lines of their own; a bracket inside a quoted item ends nothing.
    expect(
      redactText(`{\n  "tokens": [\n    "first",\n    "${fakeSecret}"\n  ],\n  "name": "x"\n}`),
    ).toBe(`{\n  "tokens": [${MASK}],\n  "name": "x"\n}`);
    expect(redactText(`{"tokens": ["a]b", "${fakeSecret}"], "n": 1}`)).toBe(
      `{"tokens": [${MASK}], "n": 1}`,
    );
    // An empty list, and a list under a bare value key, are left alone.
    for (const text of ['{"tokens": []}', '{"values": ["a", "b"]}'])
      expect(redactText(text)).toBe(text);
  });

  test("masking a masked text changes nothing: a mask is not taken for a list", () => {
    // Notifications mask quoted values themselves first, and imported history may be masked.
    for (const text of [
      `password=${fakeSecret}`,
      `password="${fakeSecret}"; next`,
      `{"tokens": ["${fakeSecret}"]}`,
      `{\n  "tokens": [\n    "${fakeSecret}"\n  ]\n}`,
      `api_keys: ['${fakeSecret}', 'b']`,
      `{"password" => "${fakeSecret}"}`,
      `mysql -u root -p${fakeSecret} db`,
    ]) {
      const once = redactText(text);
      expect(redactText(once)).toBe(once);
    }
    expect(redactText(`password=${MASK}; next`)).toBe(`password=${MASK} next`);
  });

  test("masks a long value whole, not only its start", () => {
    const long = `FAKE-${"x".repeat(20_000)}-tail`;
    for (const [text, masked] of [
      [`{"token": "${long}"}`, `{"token": "${MASK}"}`],
      [`PASSWORD='${long}' ./deploy.sh`, `PASSWORD='${MASK}' ./deploy.sh`],
      [`mysql -u root -p'${long}' db`, `mysql -u root -p${MASK} db`],
      [`mysql -u root -p${long} db`, `mysql -u root -p${MASK} db`],
    ])
      expect(redactText(text)).toBe(masked);
  });

  test("a quote that closes a searched-for key is not taken for a value", () => {
    for (const text of [
      "rg 'password:' config/ --type yaml",
      "rg 'token: ' src/",
      'grep -rn "api_key=" .env.example',
      'grep -rn "token" src/ | head',
      "“token”是什么意思",
    ])
      expect(redactText(text)).toBe(text);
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

  test("masks a MySQL or MariaDB client's -p<password> where the client is the command", () => {
    for (const [text, masked] of [
      [`mysql -u root -pS3cretPassw0rd -e "select 1"`, `mysql -u root -p${MASK} -e "select 1"`],
      ["mysqldump -uroot -p'two words' db > db.sql", `mysqldump -uroot -p${MASK} db > db.sql`],
      ["mariadb-dump -h db -pS3cret db", `mariadb-dump -h db -p${MASK} db`],
      ["cd app && sudo mysql -uroot -pS3cret", `cd app && sudo mysql -uroot -p${MASK}`],
      ["sudo -u mysql mysql -pS3cret", `sudo -u mysql mysql -p${MASK}`],
      ["MYSQL_HOST=db mysql -pS3cret < dump.sql", `MYSQL_HOST=db mysql -p${MASK} < dump.sql`],
      [
        "gunzip < db.sql.gz | /usr/local/bin/mysql -pS3cret db",
        `gunzip < db.sql.gz | /usr/local/bin/mysql -p${MASK} db`,
      ],
      [
        "set -e\n(mysqladmin -uroot -pS3cret status)",
        `set -e\n(mysqladmin -uroot -p${MASK} status)`,
      ],
      ["mysql -u root -p'cut off before its quote", `mysql -u root -p${MASK}`],
    ] as const)
      expect(redactText(text)).toBe(masked);
    // -p alone prompts; -P is the port; another command's -p is not a password,
    // even when "mysql" is one of its words or an earlier command's.
    for (const text of [
      "mysql -u root -p -P 3306",
      "mysql -u root -P3306",
      "mkdir -p build && mysql -u root",
      "uv run --with mysqlclient pytest -pno:randomly tests/",
      "pytest -k mysql -pno:randomly tests/",
      "mysql -u root -e 'select 1'; pytest -pno:randomly",
      "docker run -d -p 3306:3306 mysql:8",
      "mysql.server start && ls -p",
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

describe("masking time", () => {
  // The Host masks what it logs of every approval request, on its own thread.
  // Each rule's variable part is bounded or ends a match that cannot fail, so
  // the time grows with the text's length: rules without bounds took seconds
  // on 160 KB of these texts, and would take minutes on 1 MB.
  const size = 1_000_000;
  const fill = (unit: string, start = "") =>
    start + unit.repeat(Math.ceil((size - start.length) / unit.length));
  for (const [name, make] of [
    ["an unclosed quote full of key words", () => fill("value", '"')],
    ["a single-quoted run of key words", () => fill("password", "'")],
    ["a run of key words in curly quotes", () => fill("token", "“")],
    ["one long word of key words", () => fill("token")],
    ["a dotted run", () => fill("a.")],
    ["a hyphenated run", () => fill("a-")],
    ["mysql over and over", () => fill("mysql ")],
    ["mysql commands over and over", () => fill("; mysql -u root -p")],
    // "(" opens a command but does not end one, so each scan crosses the rest.
    ["mysql subshells over and over", () => fill("(mysql ")],
    ["token starts that never finish", () => fill("eyJ-")],
    ["a quoted secret that never ends", () => fill("a", "password='")],
    ["a private key that never ends", () => fill("Ab0+/", "-----BEGIN RSA PRIVATE KEY-----\n")],
    ["a list that never ends", () => fill('"a", ', '{"tokens": [')],
    ["lists over and over", () => fill("tokens: [")],
    ["key arrows over and over", () => fill("password => ")],
  ] as const)
    test(`stays quick on ${name}`, () => {
      const text = make();
      const started = performance.now();
      redactSecrets({ text });
      expect(performance.now() - started).toBeLessThan(2_000);
    });
});
