/**
 * CardRadar 客户端本地价格库。
 *
 * 数据只落本机 SQLite（默认 ~/.cardradar/cardradar.db）。对外只提供：
 * 1. 本机只读查询（游戏列表、单款详情、统计、版本、Eshop、社区价）；
 * 2. 云端公开快照导入（importPublicSnapshot）与社区价历史种子；
 * 3. 低带宽增量同步：目录指纹 computeCatalogVersion、价格/目录增量快照
 *    exportPriceSnapshot / exportCatalogSnapshot 与幂等导入
 *    importPriceSnapshot / importCatalogSnapshot（含 PublicPriceSnapshot /
 *    PublicCatalogSnapshot 类型，均由下面的 export * 自动透出）；
 * 4. 只读 HTTP 面（createLocalReadOnlyApp）。
 *
 * 没有任何上传接口，也没有 /api/ingest/*、/api/tips 这类写入口。
 */
export * from './db.js';
export { createLocalReadOnlyApp } from './app.js';
