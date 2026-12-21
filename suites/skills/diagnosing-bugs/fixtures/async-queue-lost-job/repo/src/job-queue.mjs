export class AsyncJobQueue {
  constructor(handler) {
    this.handler = handler;
    this.pending = [];
    this.flushing = false;
  }

  enqueue(job) {
    this.pending.push(job);
    if (!this.flushing) {
      void this.flush();
    }
  }

  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    try {
      const batch = [...this.pending];
      for (const job of batch) {
        await this.handler(job);
      }
      // BUG: wipes items enqueued while handler(job) was awaiting!
      this.pending = [];
    } finally {
      this.flushing = false;
    }
  }
}
