// Records a resident-snapshot refresh result inside the existing
// generation-output receipt (cityscroll.generation-output-receipt.v1),
// rather than a parallel receipt file. Pure so the shape is directly testable
// without spawning the production build.

export function mergeResidentSnapshotRefreshEvidence(generationReceipt, evidenceBySnapshot) {
  return {
    ...generationReceipt,
    resident_snapshot_refresh: { ...evidenceBySnapshot },
  };
}

/**
 * Record which immutable procurement release group fed this build, beside the
 * app commit, in the same generation-output receipt. Only the fields that
 * identify the input are carried; the full input receipt stays an artifact.
 */
export function mergeProcurementInputEvidence(generationReceipt, inputReceipt) {
  return {
    ...generationReceipt,
    procurement_input: {
      group_id: inputReceipt.group_id,
      derivation_hash: inputReceipt.derivation_hash,
      schema_major: inputReceipt.schema_major,
      input_digest: inputReceipt.input_digest,
      app_commit: inputReceipt.app_commit,
      producer_commit: inputReceipt.producer_commit,
      members: (inputReceipt.members || []).map((member) => ({
        dataset_id: member.dataset_id,
        release_id: member.release_id,
        manifest_sha256: member.manifest_sha256,
        observed_at: member.observed_at,
      })),
    },
  };
}
