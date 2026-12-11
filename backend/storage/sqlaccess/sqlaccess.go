// Package sqlaccess holds SQL expressions that decide what a caller may see.
// It imports nothing, so any package that queries the database can use it.
package sqlaccess

// BlobReadable is an SQL expression that is true when a caller may see the
// blob whose ID the SQL expression blob holds. The SQL expression areas holds
// the caller's blob.ReadableAreas: NULL sees everything, and a JSON array sees
// open blobs and blobs live in one of the areas it lists.
//
// areas appears twice, so it must be a named or numbered parameter, or a
// literal. Testing it for NULL outside any subquery lets SQLite skip the rest
// for a reader who sees everything, which costs nothing per row.
func BlobReadable(blob, areas string) string {
	return `(` + areas + ` IS NULL
		OR EXISTS (SELECT 1 FROM open_placements WHERE blob = ` + blob + `)
		OR EXISTS (
			SELECT 1
			FROM blob_placements rd_p
			WHERE rd_p.blob = ` + blob + `
			AND rd_p.live
			AND rd_p.area IN (SELECT value FROM json_each(` + areas + `))
		))`
}
