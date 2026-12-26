import { DELAY_REASON_LABELS, formatEta, shortId } from '../lib/api.js';

const QUICK_QUESTIONS = [
  'Where is my order right now?',
  'Why is my order delayed?',
  'When will my food arrive?',
];

function delayTone(reason) {
  switch (reason) {
    case 'ON_TIME':
      return 'ok';
    case 'PAYMENT_PENDING':
    case 'RESTAURANT_PREP_DELAY':
      return 'warn';
    case 'NO_RIDER_AVAILABLE':
    case 'RIDER_OFFLINE':
      return 'bad';
    case 'TRAFFIC_OR_DISTANCE':
      return 'info';
    default:
      return 'muted';
  }
}

export default function SupportCard({ order, thread, question, setQuestion, onAsk }) {
  const busy = thread.some((item) => item.loading);
  const hasOrder = Boolean(order?.id);

  const submit = (event) => {
    event.preventDefault();
    if (!question.trim() || busy || !hasOrder) return;
    onAsk(question);
  };

  return (
    <section className="panel support-panel" id="support">
      <div className="panel-head">
        <div>
          <span className="panel-kicker">Grounded AI support</span>
          <h2>Ask about this order 🤖</h2>
        </div>
        {order?.id && <span className="mono-chip">order {shortId(order.id, 6)}</span>}
      </div>
      <p className="panel-lede">
        Every answer is built from <strong>real order data</strong> through four deterministic tools
        (<code>get_order_status</code>, <code>get_order_events</code>, <code>get_rider_eta</code>,{' '}
        <code>classify_delay_reason</code>) — never made up. An LLM layer is optional; the fallback
        is deterministic.
      </p>

      <div className="quick-chips">
        {QUICK_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            className="chip-btn"
            disabled={!hasOrder || busy}
            onClick={() => onAsk(q)}
          >
            {q}
          </button>
        ))}
      </div>

      <form className="ask-form" onSubmit={submit}>
        <input
          type="text"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={hasOrder ? 'Type a question about your order…' : 'Place an order first to ask support'}
          maxLength={900}
          disabled={!hasOrder}
          aria-label="Question for support"
        />
        <button type="submit" className="btn btn-primary" disabled={!hasOrder || busy || !question.trim()}>
          {busy ? 'Thinking…' : 'Ask'}
        </button>
      </form>

      {!hasOrder && (
        <p className="hint-line">Support answers are tied to a specific order — place one in the demo first.</p>
      )}

      <div className="thread">
        {thread.length === 0 && hasOrder && (
          <div className="thread-empty">
            Try one of the quick questions above. Answers include the detected{' '}
            <code>delay_reason</code>, grounded tools used and ETA.
          </div>
        )}
        {thread.map((item) => (
          <article key={item.id} className="thread-item">
            <div className="bubble bubble-q">{item.q}</div>
            {item.loading && (
              <div className="bubble bubble-a bubble-loading">
                <span className="typing-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                Running tools on live order data…
              </div>
            )}
            {item.error && <div className="bubble bubble-error">{item.error}</div>}
            {item.answer && (
              <div className="bubble bubble-a">
                <p>{item.answer.answer}</p>
                <div className="answer-meta">
                  <span className={`meta-chip delay-${delayTone(item.answer.delay_reason)}`}>
                    {DELAY_REASON_LABELS[item.answer.delay_reason] || item.answer.delay_reason}
                  </span>
                  <span className="meta-chip">ETA {formatEta(item.answer.eta_seconds)}</span>
                  <span className="meta-chip">status {item.answer.status}</span>
                  <span className={`meta-chip ${item.answer.grounded ? 'meta-grounded' : ''}`}>
                    {item.answer.grounded ? '✓ grounded' : 'ungrounded'}
                  </span>
                </div>
                <div className="tool-used">
                  tools: {(item.answer.tool_calls_used || []).join(' · ') || 'none'}
                </div>
              </div>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
