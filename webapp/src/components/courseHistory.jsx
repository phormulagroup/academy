import { useState } from "react";
import { Button, Drawer, Empty, Tag } from "antd";
import dayjs from "dayjs";
import { LuAward, LuHistory } from "react-icons/lu";
import { useTranslation } from "react-i18next";

import { downloadHistoryCertificate } from "../utils/certificate";

// Cursos de anos anteriores (course_history): só a nota e o certificado. Botão sempre visível; a lista abre ao clicar
export default function CourseHistory({ rows, user }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(null);
  const [open, setOpen] = useState(false);
  const list = rows || [];

  const download = async (r) => {
    setBusy(r.id);
    await downloadHistoryCertificate(r, user);
    setBusy(null);
  };

  return (
    <>
      <Button icon={<LuHistory />} onClick={() => setOpen(true)}>
        {t("History")} ({list.length})
      </Button>
      <Drawer title={t("History")} open={open} onClose={() => setOpen(false)} size="large">
        <p className="mb-3! text-[13px] text-[#8A8D98]">{t("Courses from previous years")}</p>
        {list.length === 0 && <Empty description={t("No records from previous years")} />}
        <div className="flex flex-col gap-2">
          {list.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[#E6EAF0] p-3">
              <div className="min-w-0">
                <p className="mb-0! text-[14px] font-semibold">{r.course_name}</p>
                <p className="mb-0! text-[12px] text-[#8A8D98]">
                  {r.year}
                  {r.completed_at ? ` · ${dayjs(r.completed_at).format("DD/MM/YYYY")}` : ""}
                  {r.total ? ` · ${r.score}/${r.total} (${Math.round(r.percentage)}%)` : ""}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Tag color={r.passed ? "green" : "red"}>{r.passed ? t("Approved") : t("Not approved")}</Tag>
                {r.passed && r.id_course_certificate ? (
                  <Button size="small" icon={<LuAward />} loading={busy === r.id} onClick={() => download(r)}>
                    {t("Certificate")}
                  </Button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      </Drawer>
    </>
  );
}
