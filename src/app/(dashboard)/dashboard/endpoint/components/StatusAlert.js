"use client";

/** Reusable status alert */
export default function StatusAlert({ status, className = "" }) {
  const renderMessage = (msg) => {
    const parts = msg.split(/(https?:\/\/[^\s]+)/g);
    return parts.map((part, i) =>
      /^https?:\/\//.test(part)
        ? <a key={i} href={part} target="_blank" rel="noreferrer" className="underline font-medium">{part}</a>
        : part
    );
  };

  return (
    <div className={`rounded-[8px] border border-border-subtle p-2 text-[13px] ${className} ${status.type === "success" ? "bg-success/12 text-success" :
        status.type === "warning" ? "bg-warning/12 text-warning" :
        status.type === "info" ? "bg-brand-500/10 text-brand-300" :
          "bg-danger/12 text-danger"
      }`}>
      {renderMessage(status.message)}
    </div>
  );
}
