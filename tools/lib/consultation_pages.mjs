import {
  buildConsultationCollection, buildConsultationDetail, currentConsultations,
  renderConsultationCollectionDocument, renderConsultationDetailDocument,
} from "../../site/consultation_documents.mjs";

/** The consultation pages for one daily reading, as [route folder, page] pairs: the list, then one per consultation. */
export function consultationPages(materialization = currentConsultations()) {
  const view = buildConsultationCollection({ materialization });
  return [
    ["consultations", renderConsultationCollectionDocument(view)],
    ...view.records.map((record) => [
      `consultations/${record.id}`,
      renderConsultationDetailDocument(buildConsultationDetail(record.id, { materialization })),
    ]),
  ];
}
