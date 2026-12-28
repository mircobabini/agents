"use client";

// Shared UI for app/error.tsx and app/global-error.tsx. Inline styles only —
// global-error renders outside the root layout, so globals.css isn't available.

export const RECOVERY_FLAG = "agents-recover-fresh";

const styles: Record<string, React.CSSProperties> = {
  wrap: {
    minHeight: "100vh",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background: "#1A1510",
    color: "#F7F5F2",
    fontFamily:
      "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
    padding: "24px",
  },
  card: {
    maxWidth: "440px",
    textAlign: "center",
  },
  title: {
    fontSize: "20px",
    fontWeight: 600,
    margin: "0 0 12px",
  },
  body: {
    fontSize: "14px",
    lineHeight: 1.6,
    opacity: 0.8,
    margin: "0 0 24px",
  },
  row: {
    display: "flex",
    gap: "12px",
    justifyContent: "center",
    flexWrap: "wrap",
  },
  primary: {
    background: "#F7F5F2",
    color: "#1A1510",
    border: "none",
    borderRadius: "8px",
    padding: "10px 18px",
    fontSize: "14px",
    fontWeight: 600,
    cursor: "pointer",
  },
  secondary: {
    background: "transparent",
    color: "#F7F5F2",
    border: "1px solid rgba(247,245,242,0.3)",
    borderRadius: "8px",
    padding: "10px 18px",
    fontSize: "14px",
    fontWeight: 500,
    cursor: "pointer",
  },
};

function startFresh() {
  try {
    localStorage.setItem(RECOVERY_FLAG, "1");
  } catch {
    // localStorage unavailable — reload alone still beats a dead screen
  }
  // Drop any #chat/<id> hash so the crashing thread isn't restored from the URL.
  window.location.href = window.location.pathname;
}

export function AppErrorScreen({ retry }: { retry?: () => void }) {
  return (
    <div style={styles.wrap}>
      <div style={styles.card}>
        <h1 style={styles.title}>Something went wrong</h1>
        <p style={styles.body}>
          This page hit an error while loading. If this keeps happening on a
          specific chat, that conversation may have grown too long for the
          browser to display — starting a new chat usually fixes it.
        </p>
        <div style={styles.row}>
          <button style={styles.primary} onClick={startFresh}>
            Start a new chat
          </button>
          <button
            style={styles.secondary}
            onClick={() => (retry ? retry() : window.location.reload())}
          >
            Try again
          </button>
        </div>
      </div>
    </div>
  );
}
