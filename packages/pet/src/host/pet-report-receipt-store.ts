import { knownRows, readStateOrStartOver, writeOwnerJsonAtomic } from "./bounded-json-store.js";

interface PetReportReceipt {
  reportId: string;
  deliveredAt: number;
}

const MAX_RECEIPTS = 1_000;
const MAX_FILE_BYTES = 1024 * 1024;

export class PetReportReceiptStore {
  private receipts = new Map<string, PetReportReceipt>();
  private carried: unknown[] = [];
  private loadPromise: Promise<void> | undefined;
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
    private readonly replaceFile?: (from: string, to: string) => Promise<void>,
  ) {}

  async has(reportId: string): Promise<boolean> {
    assertReportId(reportId);
    await this.load();
    return this.receipts.has(reportId);
  }

  mark(reportId: string): Promise<void> {
    assertReportId(reportId);
    const run = this.mutationQueue
      .catch(() => undefined)
      .then(() => this.load())
      .then(async () => {
        if (this.receipts.has(reportId)) return;
        const deliveredAt = this.now();
        if (!Number.isSafeInteger(deliveredAt) || deliveredAt < 0) {
          throw new Error("invalid Mimi report receipt timestamp");
        }
        const staged = new Map(this.receipts);
        staged.set(reportId, { reportId, deliveredAt });
        while (staged.size > MAX_RECEIPTS) staged.delete(staged.keys().next().value!);
        await writeOwnerJsonAtomic(
          this.filePath,
          [...this.carried, ...staged.values()],
          MAX_FILE_BYTES,
          { replaceFile: this.replaceFile },
        );
        this.receipts = staged;
      });
    this.mutationQueue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<void> {
    if (!this.loadPromise) {
      const attempt = this.loadFromDisk().catch((error) => {
        // A transient read failure must be retryable. Caching the
        // rejected promise would poison every report for the process lifetime.
        if (this.loadPromise === attempt) this.loadPromise = undefined;
        throw error;
      });
      this.loadPromise = attempt;
    }
    await this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    const rows = await readStateOrStartOver(this.filePath, {
      maxBytes: MAX_FILE_BYTES,
      holds: "a list of delivered reports",
      parse: (value) => (Array.isArray(value) ? value : undefined),
    });
    const { known, carried } = knownRows(rows ?? [], (row) => (isReceipt(row) ? row : undefined));
    this.carried = carried;
    this.receipts = new Map();
    for (const receipt of known.slice(-MAX_RECEIPTS)) {
      this.receipts.delete(receipt.reportId);
      this.receipts.set(receipt.reportId, receipt);
    }
  }
}

function assertReportId(reportId: string): void {
  if (!/^[a-f0-9]{32}$/u.test(reportId)) throw new Error("invalid Mimi report receipt id");
}

function isReceipt(value: unknown): value is PetReportReceipt {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Partial<PetReportReceipt>;
  return (
    typeof receipt.reportId === "string" &&
    /^[a-f0-9]{32}$/u.test(receipt.reportId) &&
    Number.isSafeInteger(receipt.deliveredAt) &&
    (receipt.deliveredAt ?? -1) >= 0
  );
}
