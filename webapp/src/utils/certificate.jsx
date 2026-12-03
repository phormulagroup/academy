import axios from "axios";
import { toastRef } from "./notify";

import endpoints from "./endpoints";
import i18n from "./i18n";

// Guarda no computador um ficheiro recebido do servidor
function saveBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

// Com responseType "blob" a mensagem de erro do servidor também chega como blob: lê-a para a mostrar
async function errorMessage(err) {
  try {
    const body = JSON.parse(await err.response.data.text());
    if (body?.message) return body.message;
  } catch {
    // sem corpo legível: usa a mensagem genérica
  }
  return i18n.t("The certificate could not be generated");
}

/**
 * @function downloadCertificate
 * @description Descarrega o certificado de um curso para um utilizador. O PDF é gerado no servidor (o mesmo código da
 * pré-visualização do backoffice), a partir do modelo do curso: fundo, texto, alinhamento e posição.
 * @param {Object} item - O curso (id_course_certificate, id, name).
 * @param {Array} progress - (já não é usado: a data de conclusão vem do servidor).
 * @param {Object} user - O utilizador.
 * @returns {Promise} Resolve quando o ficheiro foi guardado (ou o erro foi mostrado): permite mostrar o estado "a gerar" no botão.
 */
export const downloadCertificate = (item, progress, user) => {
  const fileName = `${item.name}-${user.name.replace(/\s+/g, "-")}.pdf`;

  // O servidor monta o certificado a partir da BD (aluno, curso, data de conclusão e modelo) e só o emite a quem concluiu o curso:
  // o pedido leva apenas o curso e o aluno
  return axios
    .post(endpoints.course_certificate.generate, { data: { id_course: item.id, id_user: user.id } }, { responseType: "blob" })
    .then((res) => saveBlob(res.data, fileName))
    .catch(async (err) => {
      console.log(err);
      toastRef.current.error(await errorMessage(err));
    });
};

/** Certificado de um curso de anos anteriores (linha de course_history): o servidor valida o dono e a aprovação. */
export const downloadHistoryCertificate = (row, user) =>
  axios
    .post(endpoints.course_certificate.generate, { data: { id_history: row.id } }, { responseType: "blob" })
    .then((res) => saveBlob(res.data, `${row.course_name}-${user.name.replace(/\s+/g, "-")}.pdf`))
    .catch(async (err) => {
      console.log(err);
      toastRef.current.error(await errorMessage(err));
    });
