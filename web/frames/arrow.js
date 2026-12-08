// Apache Arrow is distributed as a UMD bundle, not as a module. duckdb.html loads it as a classic script (it sets
// globalThis.Arrow), and this module exports the parts that DuckDB uses, since DuckDB imports "apache-arrow".
const { RecordBatchReader, Table, Type, tableToIPC } = globalThis.Arrow;
export { RecordBatchReader, Table, Type, tableToIPC };
