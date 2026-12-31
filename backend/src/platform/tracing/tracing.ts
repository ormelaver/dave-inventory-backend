import {
  type Attributes,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  propagation,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, type SpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

/**
 * Tracing with OpenTelemetry.
 *
 * One trace follows one piece of news through the system: the webhook
 * request, the event job, a fetch if one was needed, the check that ran
 * because of it, and the finding event the consumer received. For that the
 * trace has to cross two kinds of gap:
 *
 *   - a queue: `BullJobQueue.add` puts the current position (a W3C
 *     `traceparent` string) into the job payload as `_trace`, and the
 *     worker runner continues from it;
 *   - Postgres: `pending_checks` and `outbox` rows have a `traceparent`
 *     column, written with the row and read by the relay.
 *
 * Tracing is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set. When off,
 * nothing here creates a span, and no `_trace` or `traceparent` is written.
 */

/** What crosses a gap: `{ traceparent: "00-<trace id>-<span id>-01" }`, or empty when tracing is off. */
export type TraceCarrier = Record<string, string>;

const tracer = () => trace.getTracer('dave-inventory');
let provider: TracerProvider | null = null;

/**
 * Turns tracing on for this process. `endpoint` is the collector's base URL
 * (`http://jaeger:4318`); null leaves tracing off. Tests pass their own
 * span processor instead.
 */
export function startTracing(
  service: string,
  target: { endpoint: string | null } | { processor: SpanProcessor },
): void {
  if (provider) return;
  let processor: SpanProcessor;
  if ('processor' in target) {
    processor = target.processor;
  } else if (target.endpoint === null) {
    return;
  } else {
    const url = `${target.endpoint.replace(/\/+$/, '')}/v1/traces`;
    // Batches in the background. A collector that is down costs dropped
    // spans, never a failed job.
    processor = new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url }) });
  }
  // Keeps "the current span" across awaits, which is what makes a span
  // started inside a job a child of the job's span.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': service }),
    spanProcessors: [processor],
  });
  trace.setGlobalTracerProvider(provider);
}

/** Sends what is still buffered and stops. Called when the process shuts down. */
export async function stopTracing(): Promise<void> {
  const current = provider;
  provider = null;
  if (!current) return;
  await current.shutdown().catch(() => undefined);
  trace.disable();
  context.disable();
  propagation.disable();
}

/**
 * Runs `work` inside a new span, a child of the current one. A thrown error
 * is recorded on the span and thrown again. An error that `postponed` says
 * yes to is not a failure: the span gets a `postponed` event and no error.
 */
export async function inSpan<T>(
  name: string,
  attributes: Attributes,
  work: () => Promise<T>,
  kind: SpanKind = SpanKind.INTERNAL,
  postponed: (error: unknown) => boolean = () => false,
): Promise<T> {
  if (!provider) return work();
  return tracer().startActiveSpan(name, { attributes, kind }, async (span) => {
    try {
      return await work();
    } catch (error) {
      if (postponed(error)) {
        span.addEvent('postponed');
      } else {
        span.recordException(error instanceof Error ? error : new Error(String(error)));
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      throw error;
    } finally {
      span.end();
    }
  });
}

/** The current position in the trace, to be stored in a job or a row. Empty when there is none. */
export function currentTrace(): TraceCarrier {
  const carrier: TraceCarrier = {};
  if (provider) propagation.inject(context.active(), carrier);
  return carrier;
}

/** The same as one string for a table column, or null. */
export function currentTraceparent(): string | null {
  return currentTrace().traceparent ?? null;
}

/** Runs `work` as a continuation of the trace in `carrier`. With nothing to continue, runs it as it is. */
export function continueTrace<T>(carrier: TraceCarrier | null | undefined, work: () => T): T {
  if (!provider || !carrier?.traceparent) return work();
  return context.with(propagation.extract(ROOT_CONTEXT, carrier), work);
}

/** `{ traceId }` when a span is active, for log lines. */
export function traceFields(): { traceId?: string } {
  if (!provider) return {};
  const traceId = trace.getActiveSpan()?.spanContext().traceId;
  return traceId ? { traceId } : {};
}

export { SpanKind };
