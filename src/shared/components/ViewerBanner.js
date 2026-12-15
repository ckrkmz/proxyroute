export default function ViewerBanner({ role }) {
  if (role !== "viewer") return null;

  return (
    <div
      role="status"
      className="banner-amber flex items-center gap-2 border-b px-6 py-2 text-[13px] font-medium"
    >
      <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-warning">
        visibility
      </span>
      <span>Read-only access</span>
    </div>
  );
}
