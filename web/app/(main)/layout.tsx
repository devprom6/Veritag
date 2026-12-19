import { Navbar } from "@/components/Navbar";

export default function MainLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Navbar />
      <main className="flex-1">{children}</main>
      <footer className="border-t border-slate-200 bg-white py-6 text-center text-xs text-slate-500">
        Veritag · Powered by Stellar Soroban · Chain-anchored authenticity &amp; transferable
        warranties
      </footer>
    </>
  );
}
