// Copyright (c) 2018 David Crawshaw <david@zentus.com>
//
// Permission to use, copy, modify, and distribute this software for any
// purpose with or without fee is hereby granted, provided that the above
// copyright notice and this permission notice appear in all copies.
//
// THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
// WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
// MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
// ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
// WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
// ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
// OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

// Package sqlitex provides utilities for working with SQLite.
package sqlitex // import "seed/backend/util/sqlite/sqlitex"

import (
	"fmt"
	"reflect"
	"strings"

	"seed/backend/util/sqlite"
)

// Exec executes an SQLite query.
//
// For each result row, the resultFn is called.
// Result values can be read by resultFn using stmt.Column* methods.
// If resultFn returns an error then iteration ceases and Exec returns
// the error value.
//
// Any args provided to Exec are bound to numbered parameters of the
// query using the Stmt Bind* methods. Basic reflection on args is used
// to map:
//
//	integers to BindInt64
//	floats   to BindFloat
//	[]byte   to BindBytes
//	string   to BindText
//	bool     to BindBool
//
// All other kinds are printed using fmt.Sprintf("%v", v) and passed
// to BindText.
//
// Exec is implemented using the Stmt prepare mechanism which allows
// better interactions with Go's type system and avoids pitfalls of
// passing a Go closure to cgo.
//
// As Exec is implemented using Conn.Prepare, subsequent calls to Exec
// with the same statement will reuse the cached statement object.
//
// Typical use:
//
//	conn, release, err := dbpool.WriteConn(ctx)
//	if err != nil {
//		// handle err
//	}
//	defer release()
//
//	if err := sqlitex.Exec(conn, "INSERT INTO t (a, b, c, d) VALUES (?, ?, ?, ?);", nil, "a1", 1, 42, 1); err != nil {
//		// handle err
//	}
//
//	var a []string
//	var b []int64
//	fn := func(stmt *sqlite.Stmt) error {
//		a = append(a, stmt.ColumnText(0))
//		b = append(b, stmt.ColumnInt64(1))
//		return nil
//	}
//	err := sqlitex.Exec(conn, "SELECT a, b FROM t WHERE c = ? AND d = ?;", fn, 42, 1)
//	if err != nil {
//		// handle err
//	}
func Exec(conn *sqlite.Conn, query string, resultFn func(stmt *sqlite.Stmt) error, args ...interface{}) error {
	capture := captureExecStart(conn, query, args)
	defer capture.done()
	stmt, err := conn.Prepare(query)
	if err != nil {
		return annotateErr(err)
	}
	capture.attach(stmt)
	err = exec(stmt, resultFn, args)
	resetErr := stmt.Reset()
	if err == nil {
		err = resetErr
	}
	return err
}

// ExecTransient executes an SQLite query without caching the
// underlying query.
// The interface is exactly the same as Exec.
//
// It is the spiritual equivalent of sqlite3_exec.
func ExecTransient(conn *sqlite.Conn, query string, resultFn func(stmt *sqlite.Stmt) error, args ...interface{}) (err error) {
	capture := captureExecStart(conn, query, args)
	defer capture.done()
	var stmt *sqlite.Stmt
	var trailingBytes int
	stmt, trailingBytes, err = conn.PrepareTransient(query)
	if err != nil {
		return annotateErr(err)
	}
	capture.attach(stmt)
	defer func() {
		// The breakdown lives in the statement, which Finalize frees.
		capture.collect()
		ferr := stmt.Finalize()
		if err == nil {
			err = ferr
		}
	}()
	if trailingBytes != 0 {
		return fmt.Errorf("sqlitex.Exec: query %q has trailing bytes", query)
	}
	return exec(stmt, resultFn, args)
}

func exec(stmt *sqlite.Stmt, resultFn func(stmt *sqlite.Stmt) error, args []interface{}) (err error) {
	BindArgs(stmt, args...)

	for {
		hasRow, err := stmt.Step()
		if err != nil {
			return annotateErr(err)
		}
		if !hasRow {
			break
		}
		if resultFn != nil {
			if err := resultFn(stmt); err != nil {
				if err, isError := err.(sqlite.Error); isError {
					if err.Loc == "" {
						err.Loc = "Exec"
					} else {
						err.Loc = "Exec: " + err.Loc
					}
				}
				// don't modify non-Error errors from resultFn.
				return err
			}
		}
	}
	return nil
}

func setAny(stmt *sqlite.Stmt, name string, arg any) {
	v := reflect.ValueOf(arg)
	k := v.Kind()
	switch k {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		stmt.SetInt64(name, v.Int())
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		stmt.SetInt64(name, int64(v.Uint())) //nolint:gosec
	case reflect.Float32, reflect.Float64:
		stmt.SetFloat(name, v.Float())
	case reflect.String:
		stmt.SetText(name, v.String())
	case reflect.Bool:
		stmt.SetBool(name, v.Bool())
	case reflect.Invalid:
		stmt.SetNull(name)
	case reflect.Slice:
		if k == reflect.Slice && v.Type().Elem().Kind() == reflect.Uint8 {
			stmt.SetBytes(name, v.Bytes())
		} else {
			panic("BUG: can't bind slices other than []byte")
		}
	default:
		panic("invalid bind parameter type " + k.String())
	}
}

func bindAny(stmt *sqlite.Stmt, i int, arg any) {
	v := reflect.ValueOf(arg)
	k := v.Kind()
	switch k {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		stmt.BindInt64(i, v.Int())
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		stmt.BindInt64(i, int64(v.Uint())) //nolint:gosec
	case reflect.Float32, reflect.Float64:
		stmt.BindFloat(i, v.Float())
	case reflect.String:
		stmt.BindText(i, v.String())
	case reflect.Bool:
		stmt.BindBool(i, v.Bool())
	case reflect.Invalid:
		stmt.BindNull(i)
	case reflect.Slice:
		if k == reflect.Slice && v.Type().Elem().Kind() == reflect.Uint8 {
			stmt.BindBytes(i, v.Bytes())
		} else {
			stmt.BindText(i, fmt.Sprintf("%v", arg))
		}
	default:
		panic("invalid bind parameter type " + k.String())
	}
}

// BindArgs to the prepared statement.
func BindArgs(stmt *sqlite.Stmt, args ...interface{}) {
	// Special case when passing only one argument as map[string]any,
	// in which case we use it as named parameters, instead of positional bindings.
	if len(args) == 1 {
		if am, ok := args[0].(map[string]any); ok {
			for k, v := range am {
				setAny(stmt, k, v)
			}

			return
		}
	}

	for i, arg := range args {
		i++ // parameters are 1-indexed
		bindAny(stmt, i, arg)
	}
}

func annotateErr(err error) error {
	if err, isError := err.(sqlite.Error); isError {
		if err.Loc == "" {
			err.Loc = "Exec"
		} else {
			err.Loc = "Exec: " + err.Loc
		}
		return err
	}
	return fmt.Errorf("sqlitex.Exec: %w", err)
}

// ExecScript executes a script of SQL statements.
//
// The script is wrapped in a SAVEPOINT transaction,
// which is rolled back on any error.
func ExecScript(conn *sqlite.Conn, queries string) (err error) {
	defer Save(conn)(&err)

	for {
		queries = strings.TrimSpace(queries)
		if queries == "" {
			break
		}
		var stmt *sqlite.Stmt
		var trailingBytes int
		stmt, trailingBytes, err = conn.PrepareTransient(queries)
		if err != nil {
			return err
		}
		usedBytes := len(queries) - trailingBytes
		queries = queries[usedBytes:]
		_, err := stmt.Step()
		stmt.Finalize()
		if err != nil {
			return err
		}
	}
	return nil
}
