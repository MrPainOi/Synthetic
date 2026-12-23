const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT_DIR = path.join(__dirname, '..');
const {
    buildExtractionPrompt,
    applyJmsExportRules,
    formatJmsUraianList,
    parseContainersList
} = require(path.join(ROOT_DIR, 'backend-service', 'document_parser.js'));

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
    try {
        await fn();
        console.log(`  [PASS] ${name}`);
        passed++;
    } catch (err) {
        console.error(`  [FAIL] ${name}`);
        console.error('        ', err && err.stack ? err.stack : err);
        failed++;
    }
}

(async () => {
    console.log('\n============================================================');
    console.log('PT. JMS BATAM EXPORT EXTRACTION & DASHBOARD RULES TEST');
    console.log('============================================================\n');

    await runTest('1. buildExtractionPrompt (ekspor) embeds ATURAN KHUSUS DOKUMEN EKSPOR PT. JMS BATAM', async () => {
        const prompt = buildExtractionPrompt('1. [File 1]: "351333.pdf"', 'ekspor');
        assert(prompt.includes('ATURAN KHUSUS DOKUMEN EKSPOR PT. JMS BATAM'));
        assert(prompt.includes('"containers"'));
        assert(prompt.includes('Pengelompokan Barang PER INVOICE'));
    });

    await runTest('2. parseContainersList parses (1X40) CIMU 0654728 & (1X40) CIMU 0654749 accurately', async () => {
        const containers = parseContainersList('(1X40) CIMU 0654728 / SYN037100, (1X40) CIMU 0654749 / SYN037101');
        assert.strictEqual(containers.length, 2);
        assert.deepStrictEqual(
            containers.map(c => [c.seri, c.nomor, c.ukuran, c.ukuranLabel, c.seal, c.jenisMuatan]),
            [
                [1, 'CIMU0654728', '40', '40 FEET', 'SYN037100', '8 - FCL'],
                [2, 'CIMU0654749', '40', '40 FEET', 'SYN037101', '8 - FCL']
            ]
        );
    });

    await runTest('3. formatJmsUraianList deduplicates consecutive/duplicate names, limits to 3 unique items, and appends ETC for 4th+', async () => {
        const inv1 = formatJmsUraianList([
            'PLS HARNESS SET NX',
            'SYSLOC MINI AVF 15GX1" 30CM W/CLAMP (TWIN)',
            'SYSLOC MINI AVF 15GX1" 30CM W/CLAMP (TWIN)',
            'SYSLOC MINI AVF 17GX1" 30CM W/CLAMP (TWIN)',
            'SYSLOC MINI AVF 17GX1" 30CM W/CLAMP (TWIN)'
        ]);
        assert.strictEqual(
            inv1,
            'PLS HARNESS SET NX, SYSLOC MINI AVF 15GX1" 30CM W/CLAMP (TWIN), SYSLOC MINI AVF 17GX1" 30CM W/CLAMP (TWIN)'
        );

        const inv2 = formatJmsUraianList([
            'ASS BAG SP-04-4.1 W/SP COVER T-4 HAE#34449 NON-STERILE',
            'ASS PEDIATRIC TIP NON-STERILE',
            'ASSEMBLED 200DC W/SP-05 P/N 18941 NON-STERILE',
            'SF AVF - W17G1L EX 15CM CLP (R.V) (2)',
            'WINGEATER AVF 17GX11/4" BE 30CM W/CLAMP BF STZ',
            'WINGEATER AVF 17GX11/4" BE 30CM W/CLAMP BF STZ'
        ]);
        assert.strictEqual(
            inv2,
            'ASS BAG SP-04-4.1 W/SP COVER T-4 HAE#34449 NON-STERILE, ASS PEDIATRIC TIP NON-STERILE, ASSEMBLED 200DC W/SP-05 P/N 18941 NON-STERILE, ETC'
        );
    });

    await runTest('4. applyJmsExportRules consolidates raw SKUs into 1 row per invoice with combined weights, totals, IDR, and 2 containers', async () => {
        const rawParsed = {
            shipperName: 'PT. JMS BATAM',
            consigneeName: 'JMS SINGAPORE PTE LTD',
            containerNumber: '(1X40) CIMU 0654728 / SYN037100, (1X40) CIMU 0654749 / SYN037101',
            invoices: [
                { invoiceNumber: '351333', amount: 1300928535.98, currency: 'IDR', packingListNumber: '351333', totalQty: 128000, qtyUnit: 'PCE', totalCartons: 944, netWeight: 7598.52, grossWeight: 7598.52 },
                { invoiceNumber: '351335', amount: 1419722626.54, currency: 'IDR', packingListNumber: '351335', totalQty: 567100, qtyUnit: 'PCE', totalCartons: 1148, netWeight: 6398.56, grossWeight: 6398.56 },
                { invoiceNumber: 'SMV.B2612021', amount: 59400, currency: 'IDR', packingListNumber: 'SMV.B2612021', totalQty: 396, qtyUnit: 'EA', totalCartons: 11, netWeight: 11.00, grossWeight: 22.00 }
            ],
            items: [
                { invoiceNumber: '351333', uraianJenisBarang: 'PLS HARNESS SET NX', quantity: 72000, amount: 1025186073.12 },
                { invoiceNumber: '351333', uraianJenisBarang: 'SYSLOC MINI AVF 15GX1" 30CM W/CLAMP (TWIN)', quantity: 15500, amount: 76245018.32 },
                { invoiceNumber: '351333', uraianJenisBarang: 'SYSLOC MINI AVF 15GX1" 30CM W/CLAMP (TWIN)', quantity: 34500, amount: 169706653.68 },
                { invoiceNumber: '351333', uraianJenisBarang: 'SYSLOC MINI AVF 17GX1" 30CM W/CLAMP (TWIN)', quantity: 4500, amount: 22343093.15 },
                { invoiceNumber: '351333', uraianJenisBarang: 'SYSLOC MINI AVF 17GX1" 30CM W/CLAMP (TWIN)', quantity: 1500, amount: 7447697.72 },
                { invoiceNumber: '351335', uraianJenisBarang: 'ASS BAG SP-04-4.1 W/SP COVER T-4 HAE#34449 NON-STERILE', quantity: 50000, amount: 26832026.50 },
                { invoiceNumber: '351335', uraianJenisBarang: 'ASS PEDIATRIC TIP NON-STERILE', quantity: 45000, amount: 30913248.15 },
                { invoiceNumber: '351335', uraianJenisBarang: 'ASSEMBLED 200DC W/SP-05 P/N 18941 NON-STERILE', quantity: 22500, amount: 21583903.73 },
                { invoiceNumber: '351335', uraianJenisBarang: 'SF AVF - W17G1L EX 15CM CLP (R.V) (2)', quantity: 3200, amount: 11941658.11 },
                { invoiceNumber: 'SMV.B2612021', uraianJenisBarang: 'SAFETY SCALP VEIN 22GX3/4" L (610012210) BF STZ', quantity: 48, amount: 7200 },
                { invoiceNumber: 'SMV.B2612021', uraianJenisBarang: 'SAFETY SCALP VEIN 22GX3/4" L (610012210) BF STZ', quantity: 48, amount: 7200 },
                { invoiceNumber: 'SMV.B2612021', uraianJenisBarang: 'AVF 15GX1" BE 30CM W/CLAMP KOREA BF STZ', quantity: 35, amount: 5250 },
                { invoiceNumber: 'SMV.B2612021', uraianJenisBarang: 'AVF 15GX1" BE 30CM W/CLAMP KOREA BF STZ', quantity: 35, amount: 5250 },
                { invoiceNumber: 'SMV.B2612021', uraianJenisBarang: 'WINGEATER AVF 17GX11/4" BE 30CM W/CLAMP BF STZ', quantity: 35, amount: 5250 },
                { invoiceNumber: 'SMV.B2612021', uraianJenisBarang: '211003250 JMS PACK ROLL - PLAIN (0.09X110)MM', quantity: 20, amount: 3000 }
            ]
        };

        const out = applyJmsExportRules(rawParsed);
        assert.strictEqual(out.invoiceNumber, '351333, 351335, SMV.B2612021');
        assert.strictEqual(out.packingListNumber, '351333, 351335, SMV.B2612021');
        assert.strictEqual(out.containers.length, 2);
        assert.strictEqual(out.containerNumber, 'CIMU0654728, CIMU0654749');
        assert.strictEqual(out.pengangkutContainerInfo, '(1x40) CIMU0654728, (1x40) CIMU0654749');

        assert.strictEqual(out.items.length, 3, 'Must consolidate to 3 rows (1 per invoice)');
        assert.strictEqual(out.items[0].uraianJenisBarang, 'PLS HARNESS SET NX, SYSLOC MINI AVF 15GX1" 30CM W/CLAMP (TWIN), SYSLOC MINI AVF 17GX1" 30CM W/CLAMP (TWIN)');
        assert.strictEqual(out.items[0].quantity, 128000);
        assert.strictEqual(out.items[0].beratBersih, 7598.52);
        assert.strictEqual(out.items[0].beratKotor, 7598.52);
        assert.strictEqual(out.items[0].amount, 1300928535.98);

        assert.strictEqual(out.items[1].uraianJenisBarang, 'ASS BAG SP-04-4.1 W/SP COVER T-4 HAE#34449 NON-STERILE, ASS PEDIATRIC TIP NON-STERILE, ASSEMBLED 200DC W/SP-05 P/N 18941 NON-STERILE, ETC');
        assert.strictEqual(out.items[1].quantity, 567100);
        assert.strictEqual(out.items[1].beratBersih, 6398.56);
        assert.strictEqual(out.items[1].amount, 1419722626.54);

        assert.strictEqual(out.items[2].uraianJenisBarang, 'SAFETY SCALP VEIN 22GX3/4" L (610012210) BF STZ, AVF 15GX1" BE 30CM W/CLAMP KOREA BF STZ, WINGEATER AVF 17GX11/4" BE 30CM W/CLAMP BF STZ, ETC');
        assert.strictEqual(out.items[2].quantity, 396);
        assert.strictEqual(out.items[2].beratBersih, 11);
        assert.strictEqual(out.items[2].beratKotor, 22);
        assert.strictEqual(out.items[2].amount, 59400);

        assert.strictEqual(out.netWeight, 14008.08);
        assert.strictEqual(out.grossWeight, 14019.08);
        assert.strictEqual(out.invoiceAmount, 2720710562.52);
        assert.strictEqual(out.valutaHeader, 'IDR - RUPIAH');
        assert.strictEqual(out.packageQty, 2103);
    });

    await runTest('5. PEB HTML + peb_dashboard.js render both containers in Pengangkut & Peti Kemas and IDR totals in Transaksi', async () => {
        const html = fs.readFileSync(path.join(ROOT_DIR, 'peb.html'), 'utf8');
        const js = fs.readFileSync(path.join(ROOT_DIR, 'peb_dashboard.js'), 'utf8');
        const dom = new JSDOM(html, { url: 'http://localhost:5005/peb.html', runScripts: 'outside-only' });
        dom.window.showToast = () => {};
        dom.window.fetch = async () => ({ ok: true, json: async () => null });
        dom.window.eval(js);

        const out = applyJmsExportRules({
            shipperName: 'PT. JMS BATAM',
            consigneeName: 'JMS SINGAPORE PTE LTD',
            containerNumber: '(1X40) CIMU 0654728 / SYN037100, (1X40) CIMU 0654749 / SYN037101',
            invoices: [
                { invoiceNumber: '351333', amount: 1300928535.98, currency: 'IDR', totalQty: 128000, qtyUnit: 'PCE', totalCartons: 944, netWeight: 7598.52, grossWeight: 7598.52 },
                { invoiceNumber: '351335', amount: 1419722626.54, currency: 'IDR', totalQty: 567100, qtyUnit: 'PCE', totalCartons: 1148, netWeight: 6398.56, grossWeight: 6398.56 },
                { invoiceNumber: 'SMV.B2612021', amount: 59400, currency: 'IDR', totalQty: 396, qtyUnit: 'EA', totalCartons: 11, netWeight: 11.00, grossWeight: 22.00 }
            ],
            items: [
                { invoiceNumber: '351333', uraianJenisBarang: 'PLS HARNESS SET NX', quantity: 128000, satuanBarang: 'PCE', kemasanQty: 944, beratBersih: 7598.52, beratKotor: 7598.52, amount: 1300928535.98 },
                { invoiceNumber: '351335', uraianJenisBarang: 'ASS BAG SP-04-4.1', quantity: 567100, satuanBarang: 'PCE', kemasanQty: 1148, beratBersih: 6398.56, beratKotor: 6398.56, amount: 1419722626.54 },
                { invoiceNumber: 'SMV.B2612021', uraianJenisBarang: 'SAFETY SCALP VEIN', quantity: 396, satuanBarang: 'EA', kemasanQty: 11, beratBersih: 11.00, beratKotor: 22.00, amount: 59400 }
            ]
        });

        dom.window.loadDraftData(out, false);
        const doc = dom.window.document;
        assert.strictEqual(doc.getElementById('pengangkutContainerInfo').value, '(1x40) CIMU0654728, (1x40) CIMU0654749');
        const contRows = doc.querySelectorAll('#pebContainerTableBody tr');
        assert.strictEqual(contRows.length, 2);
        assert(contRows[0].textContent.includes('CIMU0654728'));
        assert(contRows[0].textContent.includes('40 FEET'));
        assert(contRows[1].textContent.includes('CIMU0654749'));

        assert.strictEqual(doc.getElementById('valutaHeader').value, 'IDR - RUPIAH');
        assert.strictEqual(doc.getElementById('nilaiEksporHeader').value, '2,720,710,562.52');
        assert(doc.getElementById('kpiTotalAmount').textContent.startsWith('IDR '));
        assert.strictEqual(doc.getElementById('totalNetWeightKGM').value, '14008.08 KGS');
        assert.strictEqual(doc.getElementById('totalGrossWeightKGM').value, '14019.08 KGS');

        const collected = dom.window.collectFormData();
        assert.strictEqual(collected.containers.length, 2);
        assert.strictEqual(collected.items.length, 3);
        dom.window.close();
    });

    await runTest('6. content.js auto-inputs multi-containers via Peti Kemas + Tambah modal in CEISA 4.0', async () => {
        const modDir = path.join(ROOT_DIR, 'extensions', 'ceisa-auto-input');
        const dom = new JSDOM(`<!doctype html><html><body>
            <div class="ant-tabs-tabpane-active">
                <div class="ant-card">
                    <div class="ant-card-head"><div class="ant-card-head-title">Peti Kemas</div><button type="button" id="btnTambahPetiKemas">+ Tambah</button></div>
                    <div class="ant-card-body"><table><tbody id="pkRows"></tbody></table></div>
                </div>
                <div class="ant-card">
                    <div class="ant-card-head-title">Berat</div>
                    <div class="ant-row"><div class="ant-col"><label>Berat Kotor (KGM)</label></div><div class="ant-col"><input id="ceisaBruto" type="text" /></div></div>
                    <div class="ant-row"><div class="ant-col"><label>Berat Bersih (KGM)</label></div><div class="ant-col"><input id="ceisaNetto" type="text" /></div></div>
                </div>
            </div>
            <div id="modalMount"></div>
        </body></html>`, { url: 'https://portal.beacukai.go.id/', runScripts: 'outside-only' });

        const doc = dom.window.document;
        const addedContainers = [];
        doc.getElementById('btnTambahPetiKemas').addEventListener('click', () => {
            doc.getElementById('modalMount').innerHTML = `
                <div class="ant-modal-content">
                    <div class="ant-row"><div class="ant-col"><label>Nomor</label></div><div class="ant-col"><input id="mNo" type="text" /></div></div>
                    <div class="ant-row"><div class="ant-col"><label>Ukuran</label></div><div class="ant-col"><div class="ant-select"><input id="mSz" type="search" /></div></div></div>
                    <div class="ant-row"><div class="ant-col"><label>Jenis Muatan</label></div><div class="ant-col"><div class="ant-select"><input id="mMuatan" type="search" /></div></div></div>
                    <button type="button" id="mSave">Simpan</button>
                </div>`;
            doc.getElementById('mSave').addEventListener('click', () => {
                addedContainers.push({
                    nomor: doc.getElementById('mNo').value,
                    ukuran: doc.getElementById('mSz').value,
                    muatan: doc.getElementById('mMuatan').value
                });
                doc.getElementById('modalMount').innerHTML = '';
            });
        });

        dom.window.chrome = {
            runtime: { onMessage: { addListener: () => {} }, sendMessage: () => {} },
            storage: { local: { get: () => {}, set: () => {} }, onChanged: { addListener: () => {} } }
        };
        dom.window.eval(fs.readFileSync(path.join(modDir, 'module_config.js'), 'utf8'));
        dom.window.eval(fs.readFileSync(path.join(modDir, 'content.js'), 'utf8'));

        const res = await dom.window.handleCeisaAutoInputRowAsync({
            type: 'CEISA_AUTO_INPUT_ROW',
            section: 'kemasan',
            item: {
                grossWeight: '14019.08 KGS',
                netWeight: '14008.08 KGS',
                containers: [
                    { nomor: 'CIMU0654728', ukuran: '40', ukuranLabel: '40 FEET', jenisMuatan: '8 - FCL', tipe: 'General / Dry Cargo' },
                    { nomor: 'CIMU0654749', ukuran: '40', ukuranLabel: '40 FEET', jenisMuatan: '8 - FCL', tipe: 'General / Dry Cargo' }
                ]
            }
        });

        assert.strictEqual(res.ok, true);
        assert.strictEqual(addedContainers.length, 2);
        assert.deepStrictEqual(addedContainers.map(c => c.nomor), ['CIMU0654728', 'CIMU0654749']);
        assert.strictEqual(doc.getElementById('ceisaBruto').value, '14019.08 KGS');
        assert.strictEqual(doc.getElementById('ceisaNetto').value, '14008.08 KGS');
        dom.window.close();
    });

    console.log(`\n============================================================`);
    console.log(`  TOTAL: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
    console.log(`============================================================\n`);
    process.exitCode = failed > 0 ? 1 : 0;
})();
