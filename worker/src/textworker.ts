// The open-cryptology-text Worker (wrangler.text.jsonc): makes a paper's text again when its PDF
// changes (textjob.ts), in a container that runs pipeline/text_server.py. Deployed apart from the
// site, so the site's deploy (tags, health check, rollback) doesn't involve the container image.
import { Container, getContainer } from "@cloudflare/containers";
import type { Env } from "./db";
import { handleBatch, sweepEvents, type TextMessage } from "./textjob";

interface TextEnv extends Env {
  EXTRACTOR: DurableObjectNamespace<TextExtractor>;
}

export class TextExtractor extends Container<TextEnv> {
  defaultPort = 8080;
  sleepAfter = "2m";
  enableInternet = false; // a PDF in, statements out
}

export default {
  async queue(batch: MessageBatch<TextMessage>, env: TextEnv): Promise<void> {
    // One instance: the queue hands over one batch at a time (max_concurrency 1).
    const box = getContainer(env.EXTRACTOR, "text");
    await handleBatch(batch, env, (pdf, size, row) => {
      // streamed with its length: a 90 MB PDF never sits in the Worker's memory
      const body = new FixedLengthStream(size);
      pdf.pipeTo(body.writable).catch(() => {});
      return box.fetch("http://text/extract", {
        method: "POST",
        body: body.readable,
        headers: { "content-type": "application/pdf", "x-paper": encodeURIComponent(JSON.stringify(row)) },
      });
    });
  },
  async scheduled(_ctrl: ScheduledController, env: TextEnv): Promise<void> {
    const n = await sweepEvents(env);
    if (n) console.log(`text: ${n} papers queued from paper.version events`);
  },
  async fetch(): Promise<Response> {
    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<TextEnv, TextMessage>;
