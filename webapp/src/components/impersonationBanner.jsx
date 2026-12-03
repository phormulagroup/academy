import { useState } from "react";
import axios from "axios";
import { Button } from "antd";
import { LuEye } from "react-icons/lu";
import { useTranslation } from "react-i18next";

import endpoints from "../utils/endpoints";

// Faixa fixa em baixo enquanto um Admin vê a plataforma como um aluno (só leitura). "Sair" volta à sessão do Admin, na ficha desse aluno.
export default function ImpersonationBanner({ user }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);

  const exit = async () => {
    setBusy(true);
    try {
      await axios.post(endpoints.auth.impersonateStop);
      window.location.assign(`/admin/users/${user.id}`);
    } catch {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-x-0 bottom-0 z-[2000] flex flex-wrap items-center justify-center gap-3 bg-[#FF7D5A] px-4 py-2 text-white shadow-[0_-2px_8px_#00000040]">
      <LuEye />
      <span className="text-[14px] font-semibold">{t("Viewing as {{name}} (read-only)", { name: user?.name })}</span>
      <Button size="small" loading={busy} onClick={exit}>
        {t("Exit")}
      </Button>
    </div>
  );
}
