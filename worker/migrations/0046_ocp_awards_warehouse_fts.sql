-- Ranked lexical index for the OCP award warehouse read model.
--
-- D1 exports cannot include virtual tables. Re-running this file is safe: the
-- triggers converge the index with the content table and the rebuild command
-- replaces index contents from the current ocp_awards_warehouse rows.

CREATE VIRTUAL TABLE IF NOT EXISTS ocp_awards_warehouse_fts USING fts5(
  short_title,
  vendor_name,
  agency_name,
  content='ocp_awards_warehouse',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS ocp_awards_warehouse_fts_insert AFTER INSERT ON ocp_awards_warehouse BEGIN
  INSERT INTO ocp_awards_warehouse_fts(rowid, short_title, vendor_name, agency_name)
  VALUES (new.rowid, new.short_title, new.vendor_name, new.agency_name);
END;

CREATE TRIGGER IF NOT EXISTS ocp_awards_warehouse_fts_delete AFTER DELETE ON ocp_awards_warehouse BEGIN
  INSERT INTO ocp_awards_warehouse_fts(ocp_awards_warehouse_fts, rowid, short_title, vendor_name, agency_name)
  VALUES ('delete', old.rowid, old.short_title, old.vendor_name, old.agency_name);
END;

CREATE TRIGGER IF NOT EXISTS ocp_awards_warehouse_fts_update AFTER UPDATE OF short_title, vendor_name, agency_name ON ocp_awards_warehouse
WHEN old.short_title IS NOT new.short_title
  OR old.vendor_name IS NOT new.vendor_name
  OR old.agency_name IS NOT new.agency_name BEGIN
  INSERT INTO ocp_awards_warehouse_fts(ocp_awards_warehouse_fts, rowid, short_title, vendor_name, agency_name)
  VALUES ('delete', old.rowid, old.short_title, old.vendor_name, old.agency_name);
  INSERT INTO ocp_awards_warehouse_fts(rowid, short_title, vendor_name, agency_name)
  VALUES (new.rowid, new.short_title, new.vendor_name, new.agency_name);
END;

INSERT INTO ocp_awards_warehouse_fts(ocp_awards_warehouse_fts) VALUES ('rebuild');
