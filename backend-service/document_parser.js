require('dotenv').config();
const { GoogleGenAI } = require('@google/genai');
const fs = require('fs');
const path = require('path');

const delay = ms => new Promise(res => setTimeout(res, ms));

function cleanNumUniversal(v) {
    if (v === undefined || v === null || v === '' || v === 'null') return null;
    if (typeof v === 'number') return isNaN(v) ? null : v;
    const s = String(v).replace(/,/g, '').replace(/[^0-9.-]/g, '');
    if (!s || s === '-' || s === '.') return null;
    const n = parseFloat(s);
    return isNaN(n) ? null : n;
}

function mapCurrencyToValutaHeader(currency) {
    const code = String(currency || 'USD').trim().toUpperCase().split(/[\s-]+/)[0];
    const map = {
        USD: 'USD - US DOLLAR',
        IDR: 'IDR - RUPIAH',
        SGD: 'SGD - SINGAPORE DOLLAR',
        EUR: 'EUR - EURO',
        CNY: 'CNY - YUAN RENMINBI',
        RMB: 'CNY - YUAN RENMINBI',
        JPY: 'JPY - YEN'
    };
    return map[code] || (code ? `${code} - ${code}` : 'USD - US DOLLAR');
}

function parseContainersList(rawContainerText, existingContainers, defaultSeal = '') {
    const result = [];
    const seen = new Set();
    const pushCont = (entry) => {
        if (!entry) return;
        const rawNo = String(entry.nomor || entry.number || entry.containerNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!rawNo || rawNo.length < 4 || seen.has(rawNo)) return;
        seen.add(rawNo);
        const sizeMatch = String(entry.ukuran || entry.size || '').match(/(20|40|45)/);
        const sizeCode = sizeMatch ? sizeMatch[1] : '40';
        result.push({
            seri: result.length + 1,
            nomor: rawNo,
            ukuran: sizeCode,
            ukuranLabel: `${sizeCode} FEET`,
            seal: String(entry.seal || entry.segel || defaultSeal || '').trim(),
            jenisMuatan: entry.jenisMuatan || '8 - FCL',
            tipe: entry.tipe || 'General / Dry Cargo',
            invoiceNumbers: Array.isArray(entry.invoiceNumbers) ? entry.invoiceNumbers : []
        });
    };

    if (Array.isArray(existingContainers)) {
        existingContainers.forEach(c => {
            if (typeof c === 'string') {
                parseContainersList(c, null, defaultSeal).forEach(pushCont);
            } else {
                pushCont(c);
            }
        });
    }

    if (rawContainerText && typeof rawContainerText === 'string') {
        const parts = rawContainerText.split(/[,\n;&]+/).map(s => s.trim()).filter(Boolean);
        for (const part of parts) {
            const sizedMatch = part.match(/(?:\(\s*\d+\s*[xX*]\s*(20|40|45)\s*\)\s*)?([A-Z]{4})\s*(\d{6,8})(?:\s*\/\s*([A-Z0-9 -]+))?/i);
            if (sizedMatch) {
                const sizeCode = sizedMatch[1] || (part.match(/\b(20|40|45)\s*(?:FT|FEET|HC)?\b/i)?.[1]) || '40';
                const contNo = (sizedMatch[2] + sizedMatch[3]).toUpperCase();
                const seal = (sizedMatch[4] || defaultSeal || '').trim();
                pushCont({ nomor: contNo, ukuran: sizeCode, seal });
            } else {
                const tokens = part.match(/[A-Z]{4}\s*\d{6,8}/gi);
                if (tokens) {
                    const sizeFallback = part.match(/\b(20|40|45)\b/)?.[1] || '40';
                    tokens.forEach(tok => pushCont({ nomor: tok.replace(/\s+/g, ''), ukuran: sizeFallback }));
                }
            }
        }
    }

    return result;
}

function formatJmsUraianList(rawDescriptions, maxUnique = 3) {
    const rawList = Array.isArray(rawDescriptions)
        ? rawDescriptions
        : String(rawDescriptions || '').split(/,(?![^()]*\))/).map(s => s.trim());

    let hadEtc = false;
    const unique = [];
    const seenKeys = new Set();

    for (const item of rawList) {
        const clean = String(item || '').replace(/\s+/g, ' ').trim();
        if (!clean) continue;
        if (/^(?:ETC|\.\.\.)$/i.test(clean)) {
            hadEtc = true;
            continue;
        }
        const normKey = clean.toUpperCase().replace(/\s*-\s*/g, '-').replace(/\s+/g, ' ');
        if (!seenKeys.has(normKey)) {
            seenKeys.add(normKey);
            unique.push(clean);
        }
    }

    if (unique.length === 0) return '';
    const slice = unique.slice(0, maxUnique);
    if (unique.length > maxUnique || hadEtc) {
        return `${slice.join(', ')}, ETC`;
    }
    return slice.join(', ');
}

function applyJmsExportRules(parsedData) {
    if (!parsedData || typeof parsedData !== 'object') return parsedData;

    const shipper = String(parsedData.shipperName || parsedData.pengirim?.nama || '');
    const scSummary = String(parsedData.safeCheck?.summary || '');
    const scMatched = JSON.stringify(parsedData.safeCheck?.matchedIdentifiers || []);
    const isJms = /pt\.?\s*jms|jms\s*batam/i.test(`${shipper} ${scSummary} ${scMatched}`);
    if (!isJms) return parsedData;

    // 1. Kontainer & Pengangkut (termasuk ukuran (1X40)CIMU0654728)
    const parsedContainers = parseContainersList(
        parsedData.containerNumber || '',
        parsedData.containers,
        parsedData.segelKontainer || ''
    );
    if (parsedContainers.length > 0) {
        parsedData.containers = parsedContainers;
        parsedData.containerNumber = parsedContainers.map(c => c.nomor).join(', ');
        parsedData.containerSize = parsedContainers[0].ukuran;
        parsedData.containerType = 'FCL';
        const seals = parsedContainers.map(c => c.seal).filter(Boolean);
        if (seals.length > 0) {
            parsedData.segelKontainer = [...new Set(seals)].join(', ');
        }
        parsedData.pengangkutContainerInfo = parsedContainers.map(c => `(1x${c.ukuran}) ${c.nomor}`).join(', ');
    }

    // 2. Invoices & Packing Lists lengkap
    const invList = Array.isArray(parsedData.invoices) ? parsedData.invoices : [];
    if (invList.length > 0) {
        const allInvNums = invList.map(iv => String(iv.invoiceNumber || '').trim()).filter(Boolean);
        if (allInvNums.length > 0) {
            parsedData.invoiceNumber = [...new Set(allInvNums)].join(', ');
        }
        const allPlNums = invList.map(iv => String(iv.packingListNumber || iv.invoiceNumber || '').trim()).filter(Boolean);
        if ((!parsedData.packingListNumber || parsedData.packingListNumber === 'null') && allPlNums.length > 0) {
            parsedData.packingListNumber = [...new Set(allPlNums)].join(', ');
        }
    }

    // 3. Pengelompokan Barang per Invoice jika item masih mentah (SKU > jumlah invoice) atau rapikan uraian
    const rawItems = Array.isArray(parsedData.items) ? parsedData.items : [];
    const normInvKey = (val) => String(val || '').trim().toUpperCase();

    if (invList.length > 0 && rawItems.length > 0) {
        const hasInvoiceTags = rawItems.some(it => Boolean(it.invoiceNumber || it.invoiceNo));
        if (rawItems.length > invList.length && hasInvoiceTags) {
            const grouped = invList.map((inv, idx) => {
                const invKey = normInvKey(inv.invoiceNumber);
                const groupItems = rawItems.filter(it => normInvKey(it.invoiceNumber || it.invoiceNo) === invKey);
                const baseItems = groupItems.length > 0 ? groupItems : [rawItems[idx] || {}];

                const uraian = formatJmsUraianList(baseItems.map(it => it.uraianJenisBarang || it.description || ''), 3);
                const sumQty = baseItems.reduce((acc, it) => acc + (cleanNumUniversal(it.quantity ?? it.jumlahDanSatuanBarang) || 0), 0);
                const invQty = cleanNumUniversal(inv.totalQty) ?? sumQty;
                const unitMatch = String(inv.qtyUnit || baseItems[0]?.satuanBarang || baseItems[0]?.jumlahDanSatuanBarang || 'PCE').replace(/[0-9.,\s]/g, '').trim().toUpperCase() || 'PCE';

                const sumAmt = baseItems.reduce((acc, it) => acc + (cleanNumUniversal(it.amount) || 0), 0);
                const invAmt = cleanNumUniversal(inv.amount) ?? sumAmt;

                const sumNet = baseItems.reduce((acc, it) => acc + (cleanNumUniversal(it.beratBersih ?? it.netWeight) || 0), 0);
                const sumGross = baseItems.reduce((acc, it) => acc + (cleanNumUniversal(it.beratKotor ?? it.grossWeight) || 0), 0);
                const invNet = cleanNumUniversal(inv.netWeight) ?? sumNet;
                const invGross = cleanNumUniversal(inv.grossWeight) ?? (invNet > 0 && sumGross === 0 ? invNet : sumGross);

                const invCartons = cleanNumUniversal(inv.totalCartons) ?? cleanNumUniversal(baseItems[0]?.kemasanQty ?? baseItems[0]?.kemasan) ?? 1;
                const hs = baseItems.map(it => String(it.hsCode || '').replace(/\D/g, '')).find(Boolean) || '';

                return {
                    ...baseItems[0],
                    invoiceNumber: inv.invoiceNumber,
                    hsCode: hs,
                    uraianJenisBarang: uraian,
                    quantity: invQty,
                    satuanBarang: unitMatch,
                    jumlahDanSatuanBarang: `${invQty} ${unitMatch}`,
                    kemasanQty: invCartons,
                    kemasanJenis: 'CT - CARTON',
                    kemasan: `${invCartons} CT`,
                    beratBersih: invNet,
                    beratKotor: invGross || invNet,
                    amount: invAmt,
                    fob: invAmt
                };
            });
            parsedData.items = grouped;
        } else {
            // Item sudah 1-per-invoice: rapikan deskripsi & lengkapi berat/kemasan/amount dari invoices[]
            parsedData.items = rawItems.map((it, idx) => {
                const matchedInv = invList.find(iv => normInvKey(iv.invoiceNumber) === normInvKey(it.invoiceNumber || it.invoiceNo)) || invList[idx] || null;
                const formattedUraian = formatJmsUraianList(it.uraianJenisBarang || it.description || '', 3);
                const qtyVal = cleanNumUniversal(matchedInv?.totalQty) ?? cleanNumUniversal(it.quantity ?? it.jumlahDanSatuanBarang) ?? 0;
                const unitMatch = String(matchedInv?.qtyUnit || it.satuanBarang || (it.jumlahDanSatuanBarang ? String(it.jumlahDanSatuanBarang).replace(/[0-9.,]/g, '') : 'PCE')).trim().toUpperCase() || 'PCE';
                const amtVal = cleanNumUniversal(it.amount ?? it.fob) ?? cleanNumUniversal(matchedInv?.amount) ?? 0;
                const netVal = cleanNumUniversal(it.beratBersih ?? it.netWeight) ?? cleanNumUniversal(matchedInv?.netWeight) ?? 0;
                const grossVal = cleanNumUniversal(it.beratKotor ?? it.grossWeight) ?? cleanNumUniversal(matchedInv?.grossWeight) ?? netVal;
                const ctnVal = cleanNumUniversal(it.kemasanQty ?? it.kemasan) ?? cleanNumUniversal(matchedInv?.totalCartons) ?? 1;

                return {
                    ...it,
                    invoiceNumber: it.invoiceNumber || matchedInv?.invoiceNumber || '',
                    uraianJenisBarang: formattedUraian || it.uraianJenisBarang || '',
                    quantity: qtyVal,
                    satuanBarang: unitMatch,
                    jumlahDanSatuanBarang: `${qtyVal} ${unitMatch}`,
                    kemasanQty: ctnVal,
                    kemasanJenis: it.kemasanJenis || 'CT - CARTON',
                    kemasan: it.kemasan || `${ctnVal} CT`,
                    beratBersih: netVal,
                    beratKotor: grossVal > 0 ? grossVal : netVal,
                    amount: amtVal,
                    fob: amtVal
                };
            });
        }
    }

    // 4. Total Berat Gabungan Packing List & Total Harga Barang untuk Tab Transaksi
    const finalItems = Array.isArray(parsedData.items) ? parsedData.items : [];
    if (finalItems.length > 0) {
        const totalNet = parseFloat(finalItems.reduce((acc, it) => acc + (cleanNumUniversal(it.beratBersih) || 0), 0).toFixed(2));
        const totalGross = parseFloat(finalItems.reduce((acc, it) => acc + (cleanNumUniversal(it.beratKotor) || cleanNumUniversal(it.beratBersih) || 0), 0).toFixed(2));
        const totalAmount = parseFloat(finalItems.reduce((acc, it) => acc + (cleanNumUniversal(it.amount ?? it.fob) || 0), 0).toFixed(2));
        const totalCartons = finalItems.reduce((acc, it) => acc + (cleanNumUniversal(it.kemasanQty ?? it.kemasan) || 0), 0);

        if (totalNet > 0) {
            parsedData.netWeight = totalNet;
            parsedData.totalNetWeightKGM = `${totalNet} KGS`;
        }
        if (totalGross > 0) {
            parsedData.grossWeight = totalGross;
            parsedData.totalGrossWeightKGM = `${totalGross} KGS`;
        }
        if (totalAmount > 0) {
            parsedData.invoiceAmount = totalAmount;
            parsedData.nilaiEksporHeader = String(totalAmount);
        }
        if (totalCartons > 0) {
            parsedData.packageQty = totalCartons;
            parsedData.packageType = 'CT - CARTON';
            parsedData.totalKemasan = `${totalCartons} CT`;
        }
    }

    // 5. Mata uang dokumen (mis. IDR pada invoice JMS)
    const invCurr = invList.map(iv => iv.currency).find(Boolean) || parsedData.currency;
    if (invCurr) {
        parsedData.currency = String(invCurr).trim().toUpperCase();
        parsedData.valutaHeader = mapCurrencyToValutaHeader(parsedData.currency);
        if (parsedData.currency === 'IDR' && !parsedData.kursPabean) {
            parsedData.kursPabean = '1.0000';
        }
    }

    return parsedData;
}

// Helper inisialisasi Gemini API client
function getAiClient(customKey) {
    const key = customKey || process.env.GEMINI_API_KEY;
    if (!key || !key.trim()) {
        throw new Error("GEMINI_API_KEY belum diset. Silakan atur GEMINI_API_KEY di file .env atau melalui pengaturan.");
    }
    return new GoogleGenAI({ apiKey: key.trim() });
}

function buildExtractionPrompt(fileNamesList, mode = 'ekspor') {
    const isImporMode = Boolean(
        mode && (mode.toLowerCase().includes('impor') || mode.toLowerCase().includes('pib') || mode.toLowerCase().includes('import'))
    );

    const roleTitle = isImporMode
        ? 'dokumen IMPOR (PIB BC 2.0 / FTZ01) dan ekspor/impor'
        : 'dokumen ekspor/impor';

    const entityCrossCheck = isImporMode
        ? 'Periksa kesesuaian Shipper/Supplier (Pengirim Luar Negeri) dan Consignee/Importer (Penerima Indonesia) di setiap dokumen.'
        : 'Periksa kesesuaian Shipper (Eksportir/Pengirim) dan Consignee (Importir/Penerima) di setiap dokumen.';

    const routeCrossCheck = isImporMode
        ? 'Periksa kesesuaian rute (Pelabuhan Muat Luar Negeri, Pelabuhan Transit LN jika ada, dan Pelabuhan Bongkar di Indonesia), tanggal pengapalan, dan jenis komoditas barang.'
        : 'Periksa kesesuaian rute (Pelabuhan Muat & Pelabuhan Bongkar), tanggal pengapalan, dan jenis komoditas barang.';

    const imporHeaderSchemaFields = isImporMode ? `
  "jenisDokumen": "PIB",
  "cooNumber": "Nomor Certificate of Origin / Form D / Form E / Form AK / SKA jika BENAR-BENAR tertera di dokumen, atau null",
  "cooDate": "Tanggal COO (YYYY-MM-DD) atau null",
  "lartasNumber": "Nomor Dokumen Izin / Lartas (PI Kemendag / LS Surveyor) jika BENAR-BENAR tertera, atau null",
  "lartasDate": "Tanggal Dokumen Lartas (YYYY-MM-DD) atau null",
  "pengirim": {
    "nama": "Nama Lengkap Pemasok / Shipper Luar Negeri",
    "alamat": "Alamat Lengkap Pemasok Luar Negeri",
    "negara": "Kode 2 huruf & Nama Negara Pemasok (misal: 'CN - CHINA', 'SG - SINGAPORE', 'DE - GERMANY', 'JP - JAPAN', 'TW - TAIWAN', 'US - UNITED STATES')",
    "nomorIdentitas": "-",
    "jenisIdentitas": "4 - LAINNYA"
  },
  "penjual": {
    "nama": "Nama Penjual di Invoice Luar Negeri (biasanya sama dengan Pengirim)",
    "alamat": "Alamat Lengkap Penjual Luar Negeri",
    "negara": "Kode & Nama Negara Penjual"
  },
  "penerima": {
    "nama": "Nama Lengkap Importir / Penerima di Indonesia (Consignee)",
    "alamat": "Alamat Lengkap Importir di Indonesia",
    "negara": "ID - INDONESIA",
    "nomorIdentitas": "NPWP 16 digit importir jika tertera di dokumen atau null",
    "jenisIdentitas": "6 - NPWP 16 DIGIT",
    "nitku": "NITKU jika tertera atau null",
    "status": "LAINNYA"
  },
  "pembeli": {
    "nama": "Nama Pembeli di dokumen (Bill To / Sold To)",
    "alamat": "Alamat Pembeli",
    "negara": "Kode & Nama Negara Pembeli"
  },
  "pemilikBarang": {
    "nama": "Nama Pemilik Barang di Indonesia (biasanya sama dengan Penerima)",
    "alamat": "Alamat Pemilik Barang di Indonesia",
    "nomorIdentitas": "NPWP 16 digit pemilik atau null",
    "afiliasi": "TAH - Tidak berhubungan"
  },
  "caraPengangkutan": "1 - LAUT / 2 - UDARA / 3 - DARAT / 4 - POS / KURIR / 5 - MULTIMODA",
  "vesselName": "Nama Kapal atau Nomor Penerbangan Pesawat (JANGAN tulis nama bandara atau pelabuhan)",
  "voyageNumber": "Nomor Voyage kapal atau flight number jika terpisah",
  "vesselFlag": "Bendera Kebangsaan Kapal / Maskapai (misal: 'JP - JAPAN', 'SG - SINGAPORE', 'PA - PANAMA', 'ID - INDONESIA')",
  "etaDate": "Tanggal Perkiraan Tiba / ETA (YYYY-MM-DD)",
  "portLoading": "Pelabuhan Muat Asal Luar Negeri (misal: 'NRT - NARITA', 'CNSHG - SHANGHAI', 'SGSIN - SINGAPORE')",
  "portTransit": "Pelabuhan Transit Luar Negeri jika ada (misal: 'SGSIN - SINGAPORE', 'SGJUR - JURONG') atau null",
  "portDischarge": "Pelabuhan Bongkar Tujuan di INDONESIA (misal: 'IDSKP - SEKUPANG', 'IDBTM - BATAM', 'IDTPP - TANJUNG PRIOK')",
  "tpsLocation": "Lokasi TPS di pelabuhan jika tertera",
  "packageType": "Kode jenis kemasan CEISA (misal: 'BX - BOX', 'CT - CARTON', 'PK - PACKAGE', 'PX - PALLET', 'DR - DRUM', 'BG - BAG')",
  "packageQty": 816, // WAJIB ANGKA MURNI total jumlah kemasan
  "grossWeight": 12450.50, // WAJIB ANGKA MURNI total berat kotor dalam KG
  "netWeight": 11200.00, // WAJIB ANGKA MURNI total berat bersih dalam KG
  "containerSize": "20 / 40 / 45",
  "containerType": "FCL / LCL",
  "currency": "Mata uang faktur 3 huruf (USD, EUR, CNY, SGD, JPY, IDR)",
  "incoterm": "Incoterm penyerahan barang (FOB, CIF, CFR, EXW, FCA, CIP, CPT, DAP, DDP)",
  "invoiceAmount": 50000.00, // WAJIB ANGKA MURNI total nilai faktur
  "freightAmount": 0.00, // Biaya Freight jika tertera terpisah di B/L atau Invoice; jika tidak ada atau Term CIF, isi 0.00
  "insuranceAmount": 0.00, // Biaya asuransi jika tertera; jika tidak ada, isi 0.00
  "insuranceType": "LN - Luar Negeri",
  "cifAmount": 50000.00, // Total nilai CIF (invoiceAmount + freightAmount + insuranceAmount)` : '';

    const imporItemExtraSchemaFields = isImporMode ? `,
      "kodeBarang": "Kode barang / Part Number / Customer Part No jika tertera di Invoice/PL, atau '-'",
      "merek": "Merk dagang barang jika tertera di dokumen atau '-'",
      "tipe": "Tipe / model barang jika tertera atau '-'",
      "spesifikasi": "Spesifikasi teknis, part number, ukuran/dimensi jika tertera atau '-'",
      "negaraAsal": "Kode 2 huruf & Nama Negara Asal pembuatan barang (misal: 'CN - CHINA', 'JP - JAPAN', 'SG - SINGAPORE', 'DE - GERMANY', 'US - UNITED STATES')",
      "kondisi": "Barang Baru", // atau 'Bukan Baru' jika barang bekas/used
      "kategori": "4 - BAHAN BAKU", // atau '1 - BARANG MODAL', '2 - BARANG KONSUMSI'
      "asal": "1 - SEPENUHNYA DIPEROLEH DAN/ATAU DIPRODUKSI DI LUAR DAERAH PABEAN (WHOLLY OBTAINED)",
      "quantity": 3975, // WAJIB ANGKA MURNI kuantitas barang tanpa huruf satuan
      "satuanBarang": "Kode satuan CEISA 3 huruf (PCE / KGM / SET / UNT / MTR / DZN / ROL / LBR / LTR)",
      "kemasanQty": 816, // WAJIB ANGKA MURNI jumlah kemasan untuk baris barang ini
      "kemasanJenis": "Kode jenis kemasan CEISA (misal: 'BX - BOX', 'CT - CARTON', 'PK - PACKAGE', 'PX - PALLET')",
      "volume": 0.00, // Volume M3 jika tertera, default 0.00
      "fob": 25000.00, // WAJIB ANGKA MURNI nilai harga barang / FOB baris ini (sama dengan amount jika term FOB/EXW/FCA)
      "biayaTambahan": 0.00, // Biaya tambahan / diskon baris barang, default 0.00
      "hargaSatuan": 6.2893, // WAJIB ANGKA MURNI harga satuan per unit (amount / quantity)
      "freight": 0.00, // Proporsi biaya freight baris barang jika ada, default 0.00
      "asuransi": 0.00, // Proporsi biaya asuransi baris barang jika ada, default 0.00
      "cifUsd": 25000.00, // WAJIB ANGKA MURNI nilai CIF barang (proporsional FOB + Freight + Insurance)
      "tarifBm": 5.0, // Tarif Bea Masuk (%) jika tertera di dokumen atau default 5.0
      "tarifPpn": 11.0, // Tarif PPN (%) default 11.0
      "tarifPph": 2.5, // Tarif PPh Pasal 22 (%) default 2.5
      "lartas": "tidak" // 'terkena' jika barang lartas / berizin khusus, 'tidak' jika umum` : '';

    const imporExtraRules = isImporMode ? `
- ATURAN KHUSUS MODE IMPOR (PIB BC 2.0 / FTZ01):
  * JANGAN TERTUKAR PERAN: Shipper / Supplier / Vendor di dokumen adalah Pengirim & Penjual Luar Negeri; Consignee / Importer adalah Penerima & Pemilik Barang berbadan hukum di Indonesia.
  * Pelabuhan Muat ('loadingPort' / 'portLoading') adalah pelabuhan asal di Luar Negeri; Pelabuhan Bongkar ('dischargePort' / 'portDischarge') adalah pelabuhan tujuan di Indonesia. Jika terdapat pelabuhan singgah di Singapura/LN, masukkan ke 'portTransit'.
  * Sumber utama rincian barang ('uraianJenisBarang', 'kodeBarang', 'merek', 'tipe', 'spesifikasi') WAJIB diambil dari Commercial Invoice / Packing List, BUKAN menebak istilah kimia dari MSDS/SDS (seperti 'HARDENER' / 'CURING AGENT' jika tidak tertera di deskripsi komersial Invoice/PL). Simpan Part Number / Customer Part No pada field 'kodeBarang' dan/atau 'spesifikasi', tetap jaga 'uraianJenisBarang' bersih sebagai nama komoditas barang SAJA.
  * KOLOM BARANG IMPOR WAJIB LENGKAP: Karena formulir barang CEISA 4.0 PIB memiliki lebih banyak kolom, SETIAP elemen di 'items' WAJIB mengisi seluruh field impor ('hsCode', 'kodeBarang', 'uraianJenisBarang', 'merek', 'tipe', 'spesifikasi', 'negaraAsal', 'kondisi', 'kategori', 'asal', 'jumlahDanSatuanBarang', 'quantity', 'satuanBarang', 'kemasan', 'kemasanQty', 'kemasanJenis', 'beratBersih', 'beratKotor', 'volume', 'amount', 'fob', 'biayaTambahan', 'hargaSatuan', 'freight', 'asuransi', 'cifUsd', 'tarifBm', 'tarifPpn', 'tarifPph', 'lartas').
  * Jika ada biaya Freight atau Asuransi yang tertera terpisah di dokumen (Freight Invoice, Sea Waybill, B/L, atau Commercial Invoice), WAJIB ekstrak ke 'freightAmount' & 'insuranceAmount' serta alokasikan proporsinya per item.` : '';

    return `Kamu adalah sistem ahli kepabeanan Indonesia (PPJK) dan verifikator ${roleTitle} yang sangat teliti dan kritis.
Berikut daftar file dokumen yang terlampir:
${fileNamesList}

TUGAS UTAMA:
1. SAFECHECK (VALIDASI RELEVANSI ANTAR-DOKUMEN):
   Lakukan analisis perbandingan dan cross-check secara ketat: apakah SEMUA dokumen di atas memang saling berhubungan dan merupakan SATU KESATUAN PENGIRIMAN (satu shipment yang sama)?
   - Periksa konsistensi nomor: No. Invoice, No. Packing List (PL), No. Bill of Lading (B/L / Sea Waybill / Air Waybill), No. PO/Kontrak, No. Kontainer / Seal.
   - ${entityCrossCheck}
   - ${routeCrossCheck}
   - Tentukan apakah ada dokumen yang ASING, SALAH LAMPIR, atau dari PENGIRIMAN/TRANSAKSI BERBEDA.

2. EKSTRAKSI & MERGE DATA:
   Ekstrak informasi penting secara LENGKAP persis seperti teks aslinya, jangan bulatkan angka, jangan hilangkan koma, titik, atau detail apapun. Jika tidak ditemukan, isi null.

Kembalikan HANYA format JSON murni tanpa markdown/backticks (\`\`\`json):
{
  "safeCheck": {
    "isRelated": true, // WAJIB boolean: true jika SEMUA dokumen valid & 1 shipment. false jika ada dokumen yang tidak cocok/beda shipment/asing
    "confidenceScore": 95, // Angka 0 - 100
    "summary": "Ringkasan penjelasan hasil safecheck dalam bahasa Indonesia (jelaskan mengapa dokumen cocok atau jika ada indikasi tidak nyambung)",
    "matchedIdentifiers": [
      "Contoh: Nomor Invoice 98007728 cocok antara Commercial Invoice dan Packing List",
      "Contoh: Shipper PT. ABC dan Consignee XYZ terkonfirmasi sama di semua dokumen"
    ],
    "discrepanciesOrWarnings": [
      // Isi daftar jika ada ketidaksesuaian nomor, perbedaan nama/alamat pihak, atau dokumen yang patut dicurigai tidak berhubungan
    ],
    "documentList": [
      {
        "fileName": "Nama file dokumen sesuai daftar di atas",
        "documentType": "INVOICE / PACKING_LIST / BILL_OF_LADING / CERTIFICATE / OTHER",
        "belongsToShipment": true, // true jika dokumen ini bagian dari shipment, false jika tidak relevan/berbeda
        "notes": "Penjelasan singkat isi/fungsi dokumen ini"
      }
    ]
  },${imporHeaderSchemaFields}
  "blNumber": "Nomor Bill of Lading / B/L / Sea Waybill / Air Waybill (isi null jika tidak ada di dokumen)",
  "blDate": "Tanggal Bill of Lading / Shipped on Board Date",
  "invoiceNumber": "Nomor SEMUA Invoice lengkap (WAJIB gabungkan SEMUA nomor invoice yang ada dipisahkan koma, misal: '335223, 335226, SMV.B2609043, 335227, SMV.B2609044')",
  "invoiceDate": "Tanggal Invoice (jika berbeda-beda, tuliskan tanggal utama atau pisahkan koma)",
  "invoices": [
    {
      "invoiceNumber": "Nomor Invoice persis di dokumen",
      "invoiceDate": "Tanggal Invoice",
      "amount": "Nominal total invoice",
      "currency": "Mata uang (IDR, USD, dll)",
      "containerNumber": "Nomor kontainer terkait jika tertera",
      "packingListNumber": "Nomor Packing List terkait jika ada",
      "totalQty": "Total kuantitas pada invoice ini jika tertera",
      "qtyUnit": "Satuan kuantitas pada invoice ini (PCE / EA / KGM)",
      "totalCartons": "Total kemasan / CTN pada Packing List invoice ini",
      "netWeight": "Total berat bersih (Net KG) pada Packing List invoice ini",
      "grossWeight": "Total berat kotor (Gross KG) pada Packing List invoice ini",
      "type": "COMMERCIAL / SAMPLE_STORE_IN / OTHER"
    }
  ],
  "packingListNumber": "Nomor SEMUA Packing List yang bersesuaian (WAJIB gabungkan SEMUA nomor PL dipisahkan koma; isi null jika tidak ada lembar Packing List)",
  "packingListDate": "Tanggal Packing List jika ada",
  "containerNumber": "Nomor Kontainer / Peti Kemas (pisahkan koma jika lebih dari satu, misal: 'CIMU0654728, CIMU0654749')",
  "containers": [
    {
      "nomor": "Nomor kontainer tanpa spasi (misal: 'CIMU0654728')",
      "ukuran": "Ukuran kontainer ('20' / '40' / '45')",
      "seal": "Nomor segel kontainer jika tertera",
      "jenisMuatan": "8 - FCL",
      "tipe": "General / Dry Cargo",
      "invoiceNumbers": ["351333"]
    }
  ],
  "currency": "Mata uang faktur 3 huruf sesuai dokumen (IDR / USD / SGD / EUR / CNY / JPY)",
  "invoiceAmount": "Total gabungan nominal nilai seluruh invoice",
  "shipperName": "Nama Lengkap ${isImporMode ? 'Pengirim / Pemasok Luar Negeri' : 'Eksportir'}",
  "shipperAddress": "Alamat Lengkap ${isImporMode ? 'Pengirim / Pemasok Luar Negeri' : 'Eksportir'} persis di dokumen",
  "consigneeName": "Nama Lengkap ${isImporMode ? 'Importir / Penerima di Indonesia' : 'Penerima'}",
  "consigneeAddress": "Alamat Lengkap ${isImporMode ? 'Importir / Penerima di Indonesia' : 'Penerima'} persis di dokumen",
  "loadingPort": "Pelabuhan Muat${isImporMode ? ' Asal Luar Negeri' : ''}",
  "dischargePort": "Pelabuhan Bongkar${isImporMode ? ' Tujuan di Indonesia' : ''}",
  "totalKemasan": "Total jenis & jumlah kemasan dari dokumen (KHUSUS dokumen VALEO: baca Grand Total kemasan dari Packing List, utamakan jumlah box/kemasan barang, misal: '816 BOXES' atau '7 PALLETS = 816 BOXES')",
  "totalGrossWeightKGM": "Total berat kotor (tulis persis)",
  "totalNetWeightKGM": "Total berat bersih (tulis persis)",
  "items": [
    {
      "invoiceNumber": "Nomor invoice asal barang ini (wajib diisi jika multi-invoice, khususnya dokumen PT. JMS BATAM)",
      "hsCode": "Pos Tarif / HS Code barang 8 sampai 10 digit tanpa titik (misal: '85044090' atau '85124000' jika tertera di dokumen pengapalan seperti Invoice, Packing List, atau B/L. Kosongkan jika tidak ada)",
      "uraianJenisBarang": "Nama atau deskripsi komoditas barang SAJA (WAJIB HAPUS dan JANGAN sertakan part number maupun customer part no seperti (575000 / W000103691). Contoh: VS TMEAO FBP AIO with Logo 350mm 14\")",
      "jumlahDanSatuanBarang": "Misal: 3,975 PCE",
      "kemasan": "Jumlah dan jenis kemasan barang ini. KHUSUS dokumen VALEO & SINAR ASIA: nilainya SAMA SEMUA untuk seluruh baris barang, yaitu diambil dari Total Kemasan / Total Pallet Packing List / Invoice (misal: '816 BOX' untuk Valeo, atau '22 PALLET' / '22 PL' untuk Sinar Asia). JANGAN beda-beda!",
      "beratBersih": "Net weight baris barang",
      "beratKotor": "Gross weight baris barang",
      "amount": "Total harga untuk baris barang ini"${imporItemExtraSchemaFields}
    }
  ]
}

PENTING:
- ATURAN KHUSUS MULTI-INVOICE & INVOICE SAMPLE/STORE-IN/FOC:
  * WAJIB periksa SETIAP HALAMAN dokumen dari awal sampai akhir secara seksama!
  * Seringkali dokumen pengiriman memuat lembar Fax Transmission, Booking Confirmation, atau Shipping Instruction di halaman awal (misal Page 1). BACA BAIK-BAIK bagian rincian kontainer di lembar tersebut karena seringkali mencantumkan LEBIH DARI SATU INVOICE per kontainer (misal: Container CIMU 0654754 memuat Invoice 335226 DAN Invoice SMV.B2609043; Container TLHU 8158388 memuat Invoice 335227 DAN Invoice SMV.B2609044)!
  * Invoice tambahan seperti invoice sample product atau store-in (misal awalan kode SMV.B..., SAMPLE, STORE-IN, FOC) adalah DOKUMEN PABEAN RESMI DARI SHIPMENT INI. SEMUANYA WAJIB DIDETEKSI dan dicantumkan pada field 'invoiceNumber' dan array 'invoices'!
  * JANGAN PERNAH menyaring, memotong, atau mengabaikan baris barang maupun invoice sample/store-in atau invoice dengan nominal kecil!
  * Pada 'invoiceNumber': Tuliskan SEMUA nomor invoice yang ditemukan, dipisahkan koma dan spasi (contoh: '335223, 335226, SMV.B2609043, 335227, SMV.B2609044').
  * Pada 'items': WAJIB ekstrak seluruh baris barang dari SEMUA halaman dan SEMUA invoice yang ada tanpa terlewat, termasuk barang dari invoice sample/store-in!
  * Untuk field 'packingListNumber': HANYA cantumkan nomor Packing List jika BENAR-BENAR TERDAPAT lembar Packing List (Daftar Kemasan / Delivery Note) atau dokumen gabungan CIPL di dalam berkas. Jika seluruh lembar dokumen HANYA memuat lembar Invoice (Rechnung / Commercial Invoice) tanpa ada lembar Packing List terpisah, WAJIB isi 'packingListNumber': null!
  * Untuk field 'blNumber', 'cooNumber', dan 'lartasNumber': JIKA TIDAK DITEMUKAN di berkas yang diunggah, WAJIB isi null! JANGAN PERNAH mengarang atau mengasumsikan nomor jika tidak tertera di dokumen asli!
- Pada 'uraianJenisBarang': HANYA tuliskan nama atau uraian komoditas barangnya saja. JANGAN sertakan nomor part (part no) maupun customer part no (misal jangan sertakan angka dalam kurung seperti (575000 / W000103691)).
- ATURAN KEMASAN BARANG KHUSUS PT. VALEO AC INDONESIA:
  Nilai kemasan untuk SETIAP baris barang di dalam list ('items') nilainya SAMA SEMUA per Packing List, BUKAN per baris atau dibagi-bagi!
  Cara melihatnya: baca baris Grand Total kemasan pada Packing List (misal jika di baris Grand Total PL tertulis '816 BOXES', maka SEMUA baris barang kemasannya diisi '816 BOX').
  Dan pada 'totalKemasan', WAJIB cantumkan total kemasan dari Packing List tersebut (misal: '816 BOXES' atau '7 PALLETS = 816 BOXES').
- ATURAN KEMASAN BARANG KHUSUS PT. SINAR ASIA PACK:
  Nilai kemasan untuk SETIAP baris barang di dalam list ('items') nilainya juga WAJIB SAMA SEMUA, TIDAK BOLEH BERBEDA-BEDA!
  Cara melihatnya: baca TOTAL PALET yang tertera di Packing List / Invoice (misal jika total palet adalah 22 PALLETS, maka SEMUA baris barang kemasannya WAJIB diisi '22 PALLET' atau '22 PL').
  JANGAN mengisi kemasan per baris dengan angka yang berbeda-beda (misal 2, 6, 1, 2, 8, 2, 1 itu SALAH, SEMUANYA HARUS '22 PALLET')!
  Dan pada 'totalKemasan', WAJIB cantumkan total palet tersebut (misal: '22 PALLETS' atau '22 PL').
- ATURAN BERAT BARANG KHUSUS PT. SINAR ASIA PACK:
  PERHATIAN: Aturan ini HANYA BERLAKU EKSKLUSIF untuk dokumen dari perusahaan/pihak SINAR ASIA (PT. SINAR ASIA PACK). JANGAN terapkan pada dokumen dari perusahaan lain!
  Khusus dokumen Sinar Asia, Packing List tidak merinci berat kotor dan bersih per barang, melainkan hanya mencantumkan Total Weight.
  HANYA untuk dokumen Sinar Asia, hitung berat per baris barang dengan MEMBAGI Total Weight tersebut secara merata dengan jumlah baris barang (items).
  Contoh: Total Weight = 1,000 KGS dan terdapat 2 baris barang, maka masing-masing baris barang diisi:
  "beratBersih": "500.00 KGS",
  "beratKotor": "500.00 KGS" (1000 / 2 = 500).
  Dan jika 'totalNetWeightKGM' tidak tercantum di dokumen Sinar Asia, isi nilainya sama dengan 'totalGrossWeightKGM'.
  Untuk dokumen perusahaan lain (selain Sinar Asia), WAJIB ekstrak berat kotor dan bersih persis dari dokumen aslinya tanpa dibagi.
- ATURAN DOKUMEN & ENTITAS KHUSUS PT. SINAR ASIA PACK:
  * Dokumen Packing List dan Invoice adalah 1 DOKUMEN YANG SAMA (CIPL / Commercial Invoice & Packing List).
  * Nomor Packing List selalu SAMA DENGAN Nomor Invoice.
  * Sinar Asia ada 2 kegiatan: IMPOR dan EKSPOR:
    - Jika IMPOR (Pemberitahuan Impor Barang): Consignee (Importir / Penerima) adalah "PT. Sinar Asia Pack".
    - Jika EKSPOR (Pemberitahuan Ekspor Barang): Shipper / Eksportir adalah "PT. Sinar Asia Pack", dan Consignee (Pembeli / Penerima luar negeri) adalah "Golden Ben Printer Pte Ltd".
- ATURAN KHUSUS DOKUMEN EKSPOR PT. JMS BATAM:
  * Identifikasi dokumen PT. JMS BATAM (misal Shipper/Eksportir 'PT. JMS BATAM').
  * Halamanan Awal (Fax Transmission / Booking Confirmation):
    - Ambil SEMUA nomor invoice (misal: '351333, 351335, SMV.B2612021') ke 'invoiceNumber' dan rincian lengkapnya ke array 'invoices'.
    - Ambil SEMUA nomor kontainer BESERTA ukurannya (misal: '(1X40) CIMU 0654728' & '(1X40) CIMU 0654749') ke 'containers[]' (nomor tanpa spasi: 'CIMU0654728', ukuran: '40', seal: 'SYN037100', jenisMuatan: '8 - FCL') dan gabungkan nomor kontainer ke 'containerNumber'.
  * Pengelompokan Barang PER INVOICE (BUKAN per item/SKU):
    - Pada array 'items', hasilkan HANYA 1 baris barang untuk setiap 1 INVOICE (misal 3 invoice = 3 baris barang di 'items').
    - 'uraianJenisBarang': gabungkan nama barang unik dari invoice tersebut (jika item 1 & 2 atau item berurutan bernama sama, tulis sekali saja; ambil maksimal 3 nama barang yang berbeda, dan jika masih ada item ke-4 dst yang berbeda di invoice itu akhiri dengan ', ETC'). Contoh: INV 1 'PLS HARNESS SET NX, SYSLOC MINI AVF 15GX1" 30CM W/CLAMP (TWIN), SYSLOC MINI AVF 17GX1" 30CM W/CLAMP (TWIN)', INV 2 'ASS BAG SP-04-4.1 W/SP COVER T-4 HAE#34449 NON-STERILE, ASS PEDIATRIC TIP NON-STERILE, ASSEMBLED 200DC W/SP-05 P/N 18941 NON-STERILE, ETC'.
    - 'jumlahDanSatuanBarang': ambil dari TOTAL QTY pada invoice tersebut (misal: '128000 PCE', '567100 PCE', '396 EA').
    - 'kemasan': ambil dari total karton / CTN pada Packing List invoice tersebut (misal: '944 CT', '1148 CT', '11 CT').
    - 'beratBersih' & 'beratKotor': ambil dari jumlah TOTAL KG pada lembar Packing List invoice tersebut (jika PL hanya mencantumkan TOTAL KG, gunakan nilai tersebut untuk kedua kolom; jika PL mencantumkan NET TOTAL dan GROSS TOTAL terpisah seperti PL sample, gunakan masing-masing).
    - 'amount': ambil dari TOTAL AMOUNT pada invoice tersebut (beserta mata uang aslinya pada 'currency', misal 'IDR').
  * Total untuk Tab Transaksi:
    - 'totalNetWeightKGM' = gabungan jumlah seluruh berat bersih dari semua Packing List.
    - 'totalGrossWeightKGM' = gabungan jumlah seluruh berat kotor dari semua Packing List.
    - 'invoiceAmount' = gabungan jumlah seluruh amount dari semua invoice.${imporExtraRules}
- JANGAN membulatkan angka. Jika ada dokumen yang sama sekali tidak berhubungan, tetap isi data shipment utama yang sah dan laporkan secara tegas di safeCheck.`;
}

async function parseDocuments(pdfInputs, onProgress = () => { }, customApiKey = null, mode = 'ekspor') {
    const pdfPaths = pdfInputs;
    console.log(`Memproses ${pdfInputs.length} dokumen sekaligus [Mode: ${mode.toUpperCase()}]...`);
    onProgress({ step: 'init', message: `Memproses ${pdfInputs.length} dokumen sekaligus [Mode: ${mode.toUpperCase()}]...`, totalFiles: pdfInputs.length });

    try {
        const ai = getAiClient(customApiKey);
        const fileManager = ai.files;
        const uploadResults = [];
        const uploadedMeta = [];

        // Upload semua file ke Gemini
        for (let i = 0; i < pdfInputs.length; i++) {
            const inputItem = pdfInputs[i];
            const pdfPath = typeof inputItem === 'string' ? inputItem : inputItem.path;
            const fileName = (typeof inputItem === 'object' && inputItem.originalName) ? inputItem.originalName : path.basename(pdfPath);
            console.log(`Mengunggah: ${fileName} (${pdfPath})`);
            onProgress({
                step: 'upload',
                file: fileName,
                index: i,
                total: pdfInputs.length,
                status: 'running',
                message: `Mengunggah ke AI: ${fileName}`
            });
            const uploadResult = await fileManager.upload({
                file: pdfPath,
                mimeType: 'application/pdf',
            });
            uploadResults.push(uploadResult);
            uploadedMeta.push({ fileName, uri: uploadResult.uri, mimeType: uploadResult.mimeType });
            onProgress({
                step: 'upload',
                file: fileName,
                index: i,
                total: pdfInputs.length,
                status: 'done',
                message: `Berhasil diunggah: ${fileName}`
            });
        }
        console.log(`Semua file berhasil diunggah.`);
        onProgress({
            step: 'parsing',
            status: 'running',
            message: `Semua dokumen (${pdfInputs.length}) berhasil diunggah. Menghubungi Ray-OCR V.1...`
        });

        const fileNamesList = uploadedMeta.map((f, i) => `${i + 1}. [File ${i + 1}]: "${f.fileName}"`).join('\n');

        const isImporMode = Boolean(
            (mode && (mode.toLowerCase().includes('impor') || mode.toLowerCase().includes('pib') || mode.toLowerCase().includes('import')))
        );

        const prompt = buildExtractionPrompt(fileNamesList, mode);

        let result;
        let attempt = 0;
        let modelsToTry = [
            'gemini-3.5-flash-lite',
            'gemini-3.5-flash',
            'gemini-3.8-flash',
            'gemini-flash-latest'
        ];
        let maxRetries = modelsToTry.length;

        while (attempt < maxRetries) {
            let modelName = modelsToTry[attempt];
            try {
                console.log(`Mencoba ekstraksi & safecheck dengan model: ${modelName} (Percobaan ${attempt + 1}/${maxRetries})...`);
                onProgress({
                    step: 'ai',
                    status: 'running',
                    message: `Ray-OCR V.1: Menganalisis dokumen & mengekstrak data shipment...`
                });

                // Susun array parts (menggabungkan semua file + prompt teks)
                const requestParts = uploadResults.map(uploadRes => ({
                    fileData: { fileUri: uploadRes.uri, mimeType: uploadRes.mimeType }
                }));
                requestParts.push({ text: prompt });

                result = await ai.models.generateContent({
                    model: modelName,
                    contents: [
                        {
                            role: 'user',
                            parts: requestParts
                        }
                    ]
                });
                break; // Keluar loop jika sukses
            } catch (apiErr) {
                console.error(`  -> Gagal pada percobaan ${attempt + 1} (${modelName}):`, apiErr.message || apiErr);
                attempt++;
                if (attempt >= maxRetries) {
                    throw new Error("Gagal mengekstrak dokumen: " + (apiErr.message || "Server Ray-OCR Engine sedang sibuk."));
                }
                console.log(`  -> Menunggu 3 detik sebelum mencoba lagi...`);
                await delay(3000);
            }
        }
        let jsonText = result.text;
        // Membersihkan markdown jika model mengembalikannya
        jsonText = jsonText.replace(/```json/g, '').replace(/```/g, '').trim();

        const parsedData = JSON.parse(jsonText);

        // Filter / bersihkan part number dan customer part number dari uraianJenisBarang jika ada
        if (Array.isArray(parsedData.items)) {
            parsedData.items.forEach(item => {
                if (item.uraianJenisBarang) {
                    item.uraianJenisBarang = item.uraianJenisBarang
                        .replace(/\s*\(\s*[A-Za-z0-9]+\s*\/\s*[A-Za-z0-9]+\s*\)/g, '')
                        .trim();
                }
            });
        }

        // Sinkronisasi Multi-Invoice & Packing List
        if (Array.isArray(parsedData.invoices) && parsedData.invoices.length > 0) {
            const allInvNums = parsedData.invoices
                .map(inv => String(inv.invoiceNumber || '').trim())
                .filter(Boolean);
            if (allInvNums.length > 0) {
                const currentStr = String(parsedData.invoiceNumber || '');
                const missing = allInvNums.filter(n => !currentStr.includes(n));
                if (missing.length > 0 || !parsedData.invoiceNumber) {
                    parsedData.invoiceNumber = allInvNums.join(', ');
                }
            }
        }

        const isSinarAsia = Boolean(
            (parsedData.shipperName && /sinar\s*asia/i.test(parsedData.shipperName)) ||
            (parsedData.safeCheck?.matchedIdentifiers && parsedData.safeCheck.matchedIdentifiers.some(m => /sinar\s*asia/i.test(m))) ||
            (parsedData.safeCheck?.summary && /sinar\s*asia/i.test(parsedData.safeCheck.summary))
        );

        if (isSinarAsia && Array.isArray(parsedData.items) && parsedData.items.length > 0) {
            const itemCount = parsedData.items.length;
            const hasMissingWeights = parsedData.items.some(item =>
                !item.beratBersih || !item.beratKotor || item.beratBersih === 'null' || item.beratKotor === 'null'
            );

            if (hasMissingWeights) {
                const rawTotal = parsedData.totalGrossWeightKGM || parsedData.totalNetWeightKGM || '';
                const cleanTotalStr = String(rawTotal).replace(/,/g, '');
                const match = cleanTotalStr.match(/([\d.]+)\s*([A-Za-z]+)?/);

                if (match) {
                    const totalVal = parseFloat(match[1]);
                    const unit = match[2] || 'KGS';
                    if (!isNaN(totalVal) && totalVal > 0) {
                        const divided = (totalVal / itemCount).toFixed(2);
                        const allocatedWeight = `${divided} ${unit}`;
                        console.log(`[Eksklusif Sinar Asia] Total ${totalVal} ${unit} dibagi ${itemCount} barang = ${allocatedWeight} per baris.`);

                        parsedData.items.forEach(item => {
                            if (!item.beratBersih || item.beratBersih === 'null') {
                                item.beratBersih = allocatedWeight;
                            }
                            if (!item.beratKotor || item.beratKotor === 'null') {
                                item.beratKotor = allocatedWeight;
                            }
                        });

                        if (!parsedData.totalNetWeightKGM && parsedData.totalGrossWeightKGM) {
                            parsedData.totalNetWeightKGM = parsedData.totalGrossWeightKGM;
                        } else if (!parsedData.totalGrossWeightKGM && parsedData.totalNetWeightKGM) {
                            parsedData.totalGrossWeightKGM = parsedData.totalNetWeightKGM;
                        }
                    }
                }
            }
        }

        // ATURAN KHUSUS SINAR ASIA (PT. SINAR ASIA PACK): KEMASAN TOTAL PALET SAMA SEMUA PER BARIS
        if (isSinarAsia && Array.isArray(parsedData.items) && parsedData.items.length > 0) {
            let totalPallets = 0;
            // 1. Cek dari totalKemasan
            const totalStr = String(parsedData.totalKemasan || '').trim();
            const matchTotal = totalStr.match(/(\d+[\d.,]*)\s*(PALLET|PALLETS|PLT|PL)/i);
            if (matchTotal) {
                totalPallets = parseFloat(matchTotal[1].replace(/,/g, ''));
            } else {
                // 2. Jika totalKemasan hanya angka atau belum memuat 'PALLET'
                const matchNum = totalStr.match(/(\d+[\d.,]*)/);
                if (matchNum && /pallet|plt|pl/i.test(totalStr)) {
                    totalPallets = parseFloat(matchNum[1].replace(/,/g, ''));
                } else {
                    // 3. Cek apakah di items baris-baris terpecah (misal: 2, 6, 1, 2, 8, 2, 1) -> jumlahkan jadi total palet!
                    let sumP = 0;
                    parsedData.items.forEach(it => {
                        const m = String(it.kemasan || '').match(/(\d+[\d.,]*)/);
                        if (m) sumP += parseFloat(m[1].replace(/,/g, ''));
                    });
                    if (sumP > 0) totalPallets = sumP;
                }
            }

            if (totalPallets > 0) {
                const palletStr = `${totalPallets} PALLET`;
                console.log(`[Eksklusif Sinar Asia] Total ${totalPallets} PALLET diterapkan seragam ke seluruh baris barang.`);
                parsedData.items.forEach(it => {
                    it.kemasan = palletStr;
                });
                parsedData.totalKemasan = `${totalPallets} PALLETS`;
            }

            // Aturan 1 Dokumen CIPL & Consignee Sinar Asia:
            if (!parsedData.packingListNumber || parsedData.packingListNumber === 'null') {
                parsedData.packingListNumber = parsedData.invoiceNumber || '';
            }
            // Sinar Asia ada 2 kegiatan: IMPOR dan EKSPOR
            // Parameter 'mode' ('ekspor' vs 'impor') menentukan modul CEISA yang sedang aktif
            const isExportMode = !isImporMode;
            if (isExportMode) {
                // EKSPOR (PEB / BC 3.0):
                // Eksportir / Pengirim di Indonesia: PT. Sinar Asia Pack
                // Pembeli / Penerima di Singapura: Golden Ben Printer Pte Ltd
                parsedData.shipperName = 'PT. SINAR ASIA PACK';
                if (!parsedData.consigneeName || /tidak tertera|null|sinar\s*asia/i.test(parsedData.consigneeName)) {
                    parsedData.consigneeName = 'Golden Ben Printer Pte Ltd';
                }
            } else {
                // IMPOR (PIB / BC 2.0):
                // Importir / Penerima di Indonesia: PT. Sinar Asia Pack
                // Pemasok / Pengirim di Singapura / Luar Negeri: Golden Ben Printer Pte Ltd
                parsedData.consigneeName = 'PT. SINAR ASIA PACK';
                if (!parsedData.shipperName || /tidak tertera|null|sinar\s*asia/i.test(parsedData.shipperName)) {
                    parsedData.shipperName = 'Golden Ben Printer Pte Ltd';
                }
            }
        }

        // ATURAN KHUSUS VALEO (PT. VALEO AC INDONESIA):
        // Kemasan semua baris barang nilainya SAMA per Packing List, diambil dari total kemasan PL (misal: 816 BOX)
        const isValeo = Boolean(
            (parsedData.shipperName && /valeo/i.test(parsedData.shipperName)) ||
            (parsedData.safeCheck?.matchedIdentifiers && parsedData.safeCheck.matchedIdentifiers.some(m => /valeo/i.test(m))) ||
            (parsedData.safeCheck?.summary && /valeo/i.test(parsedData.safeCheck.summary))
        );

        if (isValeo && Array.isArray(parsedData.items) && parsedData.items.length > 0) {
            let valeoPack = '';
            for (const it of parsedData.items) {
                if (it.kemasan && /\d+/.test(it.kemasan)) {
                    valeoPack = it.kemasan;
                    break;
                }
            }
            if (!valeoPack && parsedData.totalKemasan) {
                const boxMatch = String(parsedData.totalKemasan).match(/([\d.,]+)\s*(BOX|BOXES|BX|CTN|CARTON|CARTONS)/i);
                if (boxMatch) {
                    valeoPack = `${boxMatch[1]} BOX`;
                } else {
                    const numMatch = String(parsedData.totalKemasan).match(/([\d.,]+)/);
                    valeoPack = numMatch ? `${numMatch[1]} BOX` : parsedData.totalKemasan;
                }
            }
            if (valeoPack) {
                parsedData.items.forEach(it => {
                    it.kemasan = valeoPack;
                });
            }
        } else if (Array.isArray(parsedData.items) && parsedData.items.length > 0) {
            // Auto-alokasi kemasan per baris barang jika belum terisi oleh AI (Non-Valeo)
            const missingKemasan = parsedData.items.some(i => !i.kemasan);
            if (missingKemasan) {
                const totalKemasanStr = String(parsedData.totalKemasan || '').trim();
                const countMatch = totalKemasanStr.match(/(\d+[\d.,]*)\s*([A-Za-z]+)?/);
                let totalCount = countMatch ? parseFloat(countMatch[1].replace(/,/g, '')) : 0;
                let packType = 'BX';
                if (/pallet|plt/i.test(totalKemasanStr)) packType = 'PLT';
                else if (/box|boxes|bx/i.test(totalKemasanStr)) packType = 'BOX';
                else if (/package|pkg|pk/i.test(totalKemasanStr)) packType = 'PKG';
                else if (/carton|ctn|ct/i.test(totalKemasanStr)) packType = 'CTN';
                else if (countMatch && countMatch[2]) packType = countMatch[2].toUpperCase();

                if (parsedData.items.length === 1 && totalCount > 0) {
                    parsedData.items[0].kemasan = `${totalCount} ${packType}`;
                } else if (totalCount > 0 && totalCount >= parsedData.items.length) {
                    let sumQty = 0;
                    parsedData.items.forEach(it => {
                        const q = parseFloat(String(it.jumlahDanSatuanBarang || '').replace(/[^0-9.]/g, '')) || 0;
                        sumQty += q;
                    });
                    let remaining = totalCount;
                    parsedData.items.forEach((it, idx) => {
                        if (it.kemasan) return;
                        if (idx === parsedData.items.length - 1) {
                            it.kemasan = `${Math.max(1, Math.round(remaining))} ${packType}`;
                        } else {
                            const q = parseFloat(String(it.jumlahDanSatuanBarang || '').replace(/[^0-9.]/g, '')) || 0;
                            const alloc = sumQty > 0 ? Math.round((q / sumQty) * totalCount) : Math.floor(totalCount / parsedData.items.length);
                            const finalAlloc = Math.max(1, alloc);
                            it.kemasan = `${finalAlloc} ${packType}`;
                            remaining -= finalAlloc;
                        }
                    });
                } else {
                    parsedData.items.forEach(it => {
                        if (!it.kemasan) it.kemasan = `1 ${packType}`;
                    });
                }
            }
        }

        // ATURAN KHUSUS PT. JMS BATAM (Multi-Invoice, Multi-Container, Konsolidasi Barang per Invoice, Total Berat & Harga Transaksi)
        if (!isImporMode) {
            applyJmsExportRules(parsedData);
        }

        // =======================================================
        // HARMONISASI & NORMALISASI DUA ARAH (EKSPOR <-> IMPOR CEISA 4.0)
        // =======================================================
        const cleanNum = (v) => {
            if (v === undefined || v === null || v === '' || v === 'null') return null;
            if (typeof v === 'number') return isNaN(v) ? null : v;
            const s = String(v).replace(/,/g, '').replace(/[^0-9.-]/g, '');
            const n = parseFloat(s);
            return isNaN(n) ? null : n;
        };

        const detectPackCode = (str) => {
            const s = String(str || '').toLowerCase();
            if (s.includes('pal')) return 'PX - PALLET';
            if (s.includes('box') || s.includes('bx')) return 'BX - BOX';
            if (s.includes('ctn') || s.includes('carton')) return 'CT - CARTON';
            if (s.includes('pkg') || s.includes('pack')) return 'PK - PACKAGE';
            if (s.includes('drum')) return 'DR - DRUM';
            if (s.includes('bag')) return 'BG - BAG';
            return 'BX - BOX';
        };

        const resolveCountryCode = (text, defaultCode = 'CN - CHINA') => {
            if (!text) return defaultCode;
            const s = String(text).toUpperCase();
            if (s.includes('JAPAN') || s.includes('TOKYO') || s.includes('CHIYODA') || /\bJP\b/.test(s)) return 'JP - JAPAN';
            if (s.includes('SINGAPORE') || /\bSG\b/.test(s)) return 'SG - SINGAPORE';
            if (s.includes('CHINA') || s.includes('SHANGHAI') || s.includes('GUANGDONG') || s.includes('KUNSHAN') || /\bCN\b/.test(s)) return 'CN - CHINA';
            if (s.includes('KOREA') || s.includes('SEOUL') || /\bKR\b/.test(s)) return 'KR - SOUTH KOREA';
            if (s.includes('TAIWAN') || s.includes('TAIPEI') || /\bTW\b/.test(s)) return 'TW - TAIWAN';
            if (s.includes('GERMANY') || s.includes('DEUTSCHLAND') || /\bDE\b/.test(s)) return 'DE - GERMANY';
            if (s.includes('UNITED STATES') || s.includes('USA') || /\bUS\b/.test(s)) return 'US - UNITED STATES';
            if (s.includes('MALAYSIA') || /\bMY\b/.test(s)) return 'MY - MALAYSIA';
            if (s.includes('THAILAND') || s.includes('BANGKOK') || /\bTH\b/.test(s)) return 'TH - THAILAND';
            if (s.includes('INDONESIA') || s.includes('BATAM') || s.includes('JAKARTA') || /\bID\b/.test(s)) return 'ID - INDONESIA';
            return defaultCode;
        };

        // 1. Normalisasi Entitas CEISA 4.0
        parsedData.entitas = parsedData.entitas || {};
        parsedData.pengirim = parsedData.pengirim || parsedData.entitas.pengirim || {};
        parsedData.penjual = parsedData.penjual || parsedData.entitas.penjual || {};
        parsedData.penerima = parsedData.penerima || parsedData.entitas.penerima || {};
        parsedData.pembeli = parsedData.pembeli || parsedData.entitas.pembeli || {};
        parsedData.pemilikBarang = parsedData.pemilikBarang || parsedData.entitas.pemilikBarang || parsedData.entitas.pemilik || {};

        if (isImporMode) {
            // Pada IMPOR: Shipper dokumen = Pengirim & Penjual Luar Negeri
            if (!parsedData.pengirim.nama && parsedData.shipperName) parsedData.pengirim.nama = parsedData.shipperName;
            if (!parsedData.pengirim.alamat && parsedData.shipperAddress) parsedData.pengirim.alamat = parsedData.shipperAddress;
            parsedData.pengirim.negara = resolveCountryCode(parsedData.pengirim.negara || parsedData.pengirim.alamat || parsedData.shipperAddress, 'JP - JAPAN');
            parsedData.pengirim.jenisIdentitas = parsedData.pengirim.jenisIdentitas || '4 - LAINNYA';
            parsedData.pengirim.nomorIdentitas = parsedData.pengirim.nomorIdentitas || '-';

            if (!parsedData.penjual.nama) parsedData.penjual.nama = parsedData.pengirim.nama;
            if (!parsedData.penjual.alamat) parsedData.penjual.alamat = parsedData.pengirim.alamat;
            parsedData.penjual.negara = resolveCountryCode(parsedData.penjual.negara || parsedData.penjual.alamat || parsedData.pengirim.negara, parsedData.pengirim.negara);
            parsedData.penjual.jenisIdentitas = parsedData.penjual.jenisIdentitas || '4 - LAINNYA';
            parsedData.penjual.nomorIdentitas = parsedData.penjual.nomorIdentitas || '-';

            // Consignee dokumen = Penerima, Pembeli, Pemilik Barang di Indonesia
            if (!parsedData.penerima.nama && parsedData.consigneeName) parsedData.penerima.nama = parsedData.consigneeName;
            if (!parsedData.penerima.alamat && parsedData.consigneeAddress) parsedData.penerima.alamat = parsedData.consigneeAddress;
            parsedData.penerima.negara = 'ID - INDONESIA';
            parsedData.penerima.jenisIdentitas = parsedData.penerima.jenisIdentitas || '6 - NPWP 16 DIGIT';
            parsedData.penerima.status = parsedData.penerima.status || 'LAINNYA';

            if (!parsedData.pembeli.nama) parsedData.pembeli.nama = parsedData.penerima.nama;
            if (!parsedData.pembeli.alamat) parsedData.pembeli.alamat = parsedData.penerima.alamat;
            parsedData.pembeli.negara = resolveCountryCode(parsedData.pembeli.negara || parsedData.pembeli.alamat, 'ID - INDONESIA');
            parsedData.pembeli.jenisIdentitas = parsedData.pembeli.jenisIdentitas || (parsedData.pembeli.negara === 'ID - INDONESIA' ? '6 - NPWP 16 DIGIT' : '4 - LAINNYA');
            parsedData.pembeli.nomorIdentitas = parsedData.pembeli.nomorIdentitas || (parsedData.pembeli.negara === 'ID - INDONESIA' ? parsedData.penerima.nomorIdentitas : '-');

            if (!parsedData.pemilikBarang.nama) parsedData.pemilikBarang.nama = parsedData.penerima.nama;
            if (!parsedData.pemilikBarang.alamat) parsedData.pemilikBarang.alamat = parsedData.penerima.alamat;
            parsedData.pemilikBarang.jenisIdentitas = parsedData.pemilikBarang.jenisIdentitas || parsedData.penerima.jenisIdentitas;
            parsedData.pemilikBarang.nomorIdentitas = parsedData.pemilikBarang.nomorIdentitas || parsedData.penerima.nomorIdentitas;
            parsedData.pemilikBarang.afiliasi = parsedData.pemilikBarang.afiliasi || 'TAH - Tidak berhubungan';
        } else {
            // Pada EKSPOR: Shipper dokumen = Eksportir Indonesia, Consignee = Penerima Luar Negeri
            if (!parsedData.pengirim.nama && parsedData.shipperName) parsedData.pengirim.nama = parsedData.shipperName;
            if (!parsedData.pengirim.alamat && parsedData.shipperAddress) parsedData.pengirim.alamat = parsedData.shipperAddress;
            if (!parsedData.penerima.nama && parsedData.consigneeName) parsedData.penerima.nama = parsedData.consigneeName;
            if (!parsedData.penerima.alamat && parsedData.consigneeAddress) parsedData.penerima.alamat = parsedData.consigneeAddress;
        }

        // Sinkronisasi property flat/root
        parsedData.pengirimName = parsedData.pengirim.nama || parsedData.shipperName || '';
        parsedData.pengirimAddress = parsedData.pengirim.alamat || parsedData.shipperAddress || '';
        parsedData.pengirimCountry = parsedData.pengirim.negara || resolveCountryCode(parsedData.pengirimAddress, 'CN - CHINA');
        parsedData.pengirimId = parsedData.pengirim.nomorIdentitas || '-';
        parsedData.pengirimIdType = parsedData.pengirim.jenisIdentitas || '4 - LAINNYA';

        parsedData.penjualName = parsedData.penjual.nama || parsedData.pengirimName;
        parsedData.penjualAddress = parsedData.penjual.alamat || parsedData.pengirimAddress;
        parsedData.penjualCountry = parsedData.penjual.negara || parsedData.pengirimCountry;
        parsedData.penjualId = parsedData.penjual.nomorIdentitas || '-';
        parsedData.penjualIdType = parsedData.penjual.jenisIdentitas || '4 - LAINNYA';

        parsedData.penerimaName = parsedData.penerima.nama || parsedData.consigneeName || '';
        parsedData.penerimaAddress = parsedData.penerima.alamat || parsedData.consigneeAddress || '';
        parsedData.penerimaCountry = parsedData.penerima.negara || 'ID - INDONESIA';
        parsedData.penerimaId = parsedData.penerima.nomorIdentitas || '';
        parsedData.penerimaNitku = parsedData.penerima.nitku || '';
        parsedData.penerimaStatus = parsedData.penerima.status || 'LAINNYA';

        parsedData.pembeliName = parsedData.pembeli.nama || parsedData.penerimaName;
        parsedData.pembeliAddress = parsedData.pembeli.alamat || parsedData.penerimaAddress;
        parsedData.pembeliCountry = parsedData.pembeli.negara || 'ID - INDONESIA';
        parsedData.pembeliId = parsedData.pembeli.nomorIdentitas || parsedData.penerimaId;

        parsedData.pemilikName = parsedData.pemilikBarang.nama || parsedData.penerimaName;
        parsedData.pemilikAddress = parsedData.pemilikBarang.alamat || parsedData.penerimaAddress;
        parsedData.pemilikId = parsedData.pemilikBarang.nomorIdentitas || parsedData.penerimaId;
        parsedData.pemilikAfiliasi = parsedData.pemilikBarang.afiliasi || 'TAH - Tidak berhubungan';

        // Dual-mapping untuk kompatibilitas PEB
        parsedData.shipperName = isImporMode ? parsedData.pengirimName : (parsedData.shipperName || parsedData.pengirimName);
        parsedData.shipperAddress = isImporMode ? parsedData.pengirimAddress : (parsedData.shipperAddress || parsedData.pengirimAddress);
        parsedData.consigneeName = isImporMode ? parsedData.penerimaName : (parsedData.consigneeName || parsedData.penerimaName);
        parsedData.consigneeAddress = isImporMode ? parsedData.penerimaAddress : (parsedData.consigneeAddress || parsedData.penerimaAddress);

        // 2. Normalisasi Pengangkut
        parsedData.portLoading = parsedData.portLoading || parsedData.loadingPort || '';
        parsedData.portDischarge = parsedData.portDischarge || parsedData.dischargePort || '';

        // Deteksi Cara Pengangkutan (1=LAUT, 2=UDARA, 3=DARAT, 4=POS, 5=MULTIMODA)
        const rawCara = String(parsedData.caraPengangkutan || '').toLowerCase();
        if (rawCara.includes('udara') || rawCara.includes('air') || rawCara.includes('flight') || rawCara.includes('hawb') || rawCara === '2' || rawCara.startsWith('2') || rawCara.startsWith('4 - u')) {
            parsedData.caraPengangkutan = '2 - UDARA';
        } else if (rawCara.includes('darat') || rawCara.includes('truck') || rawCara.includes('road') || rawCara === '3' || rawCara.startsWith('3')) {
            parsedData.caraPengangkutan = '3 - DARAT';
        } else if (rawCara.includes('pos') || rawCara.includes('kurir')) {
            parsedData.caraPengangkutan = '4 - POS / KURIR';
        } else if (rawCara.includes('multi')) {
            parsedData.caraPengangkutan = '5 - MULTIMODA';
        } else {
            parsedData.caraPengangkutan = '1 - LAUT';
        }

        // Koreksi Pelabuhan Transit vs Tujuan untuk Impor Indonesia
        if (isImporMode) {
            const rawDischarge = String(parsedData.portDischarge || '');
            if (/singapore|changi|jurong|\bsin\b/i.test(rawDischarge)) {
                if (!parsedData.portTransit) {
                    parsedData.portTransit = /jurong/i.test(rawDischarge) ? 'SGJUR - JURONG' : 'SGSIN - SINGAPORE';
                }
                const consLoc = String(parsedData.penerima?.alamat || parsedData.consigneeAddress || '').toUpperCase();
                if (consLoc.includes('BATAM') || consLoc.includes('SEKUPANG') || consLoc.includes('PANBIL') || consLoc.includes('MUKA KUNING')) {
                    parsedData.portDischarge = 'IDSKP - SEKUPANG';
                } else if (consLoc.includes('BATU AMPAR')) {
                    parsedData.portDischarge = 'IDBAP - BATU AMPAR';
                } else if (consLoc.includes('PRIOK') || consLoc.includes('JAKARTA') || consLoc.includes('BEKASI')) {
                    parsedData.portDischarge = 'IDTPP - TANJUNG PRIOK';
                } else {
                    parsedData.portDischarge = 'IDSKP - SEKUPANG';
                }
            }
        }
        parsedData.loadingPort = parsedData.portLoading;
        parsedData.dischargePort = parsedData.portDischarge;
        parsedData.vesselName = parsedData.vesselName || parsedData.namaPengangkut || '';
        parsedData.voyageNumber = parsedData.voyageNumber || '';
        parsedData.vesselFlag = parsedData.vesselFlag || parsedData.benderaPengangkut || '';
        parsedData.etaDate = parsedData.etaDate || parsedData.tglPerkiraanEkspor || parsedData.blDate || '';

        // 3. Normalisasi Kemasan & Berat (Angka Murni & String CEISA)
        const parsedGross = cleanNum(parsedData.grossWeight) ?? cleanNum(parsedData.totalGrossWeightKGM) ?? 0;
        const parsedNet = cleanNum(parsedData.netWeight) ?? cleanNum(parsedData.totalNetWeightKGM) ?? 0;
        const parsedPkgQty = cleanNum(parsedData.packageQty) ?? cleanNum(parsedData.totalKemasan) ?? 1;
        const packCode = parsedData.packageType || detectPackCode(parsedData.totalKemasan);

        parsedData.grossWeight = parsedGross;
        parsedData.netWeight = (parsedNet > 0) ? parsedNet : parsedGross;
        parsedData.packageQty = parsedPkgQty;
        parsedData.packageType = packCode;
        parsedData.totalGrossWeightKGM = `${parsedData.grossWeight} KGS`;
        parsedData.totalNetWeightKGM = `${parsedData.netWeight} KGS`;
        parsedData.totalKemasan = `${parsedData.packageQty} ${packCode.split(' ')[0]}`;

        // 4. Normalisasi Transaksi & CIF
        parsedData.currency = parsedData.currency || parsedData.invoices?.[0]?.currency || 'USD';
        parsedData.valutaHeader = parsedData.valutaHeader || mapCurrencyToValutaHeader(parsedData.currency);
        parsedData.incoterm = parsedData.incoterm || 'FOB';
        parsedData.invoiceAmount = cleanNum(parsedData.invoiceAmount) ?? cleanNum(parsedData.invoices?.[0]?.amount) ?? 0;
        parsedData.nilaiEksporHeader = parsedData.nilaiEksporHeader || (parsedData.invoiceAmount ? String(parsedData.invoiceAmount) : '');
        parsedData.freightAmount = cleanNum(parsedData.freightAmount) ?? 0;
        parsedData.insuranceAmount = cleanNum(parsedData.insuranceAmount) ?? 0;
        parsedData.insuranceType = parsedData.insuranceType || 'LN - Luar Negeri';
        parsedData.cifAmount = cleanNum(parsedData.cifAmount) ?? (parsedData.invoiceAmount + parsedData.freightAmount + parsedData.insuranceAmount);

        // 5. Normalisasi Item/Barang
        if (Array.isArray(parsedData.items) && parsedData.items.length > 0) {
            const exchangeRate = 16300;
            const totalItemFob = parsedData.items.reduce((acc, it) => acc + (cleanNum(it.amount) ?? cleanNum(it.fob) ?? 0), 0);
            const totalFreight = cleanNum(parsedData.freightAmount) ?? 0;
            const totalInsurance = cleanNum(parsedData.insuranceAmount) ?? 0;

            parsedData.items.forEach((it, idx) => {
                it.seri = idx + 1;
                const hsDigits = String(it.hsCode || it.posTarif || '').replace(/\D/g, '');
                it.hsCode = hsDigits ? hsDigits.padEnd(8, '0').slice(0, 10) : '';
                it.kodeBarang = it.kodeBarang || it.partNumber || it.partNo || it.itemCode || '-';
                // Normalisasi nama barang jika tercemar istilah teknis MSDS (seperti HARDENER):
                if (it.uraianJenisBarang) {
                    let desc = it.uraianJenisBarang.trim();
                    const fullContext = `${parsedData.safeCheck?.summary || ''} ${JSON.stringify(parsedData.safeCheck?.matchedIdentifiers || [])} ${JSON.stringify(parsedData.safeCheck?.documentList || [])}`;
                    if (/pelucure/i.test(fullContext) || /pelucure/i.test(it.uraianJenisBarang) || /pelucure/i.test(it.spesifikasi || '')) {
                        if (/^hardener$/i.test(desc) || /^pelucure\s+hardener$/i.test(desc)) {
                            it.uraianJenisBarang = 'PELUCURE (A61301T3152X)';
                            it.merek = 'PELUCURE';
                            it.tipe = it.tipe && it.tipe !== '-' ? it.tipe : 'HY-680';
                            it.spesifikasi = 'HY-680 1KG/UNCAN';
                        } else if (/\bhardener\b/i.test(desc)) {
                            it.uraianJenisBarang = desc.replace(/\bhardener\b/gi, '').replace(/\s{2,}/g, ' ').trim();
                        }
                    }
                }
                it.merek = it.merek || it.merk || '-';
                if (/pelnox/i.test(it.merek) && /pelucure/i.test(it.uraianJenisBarang || '')) {
                    it.merek = 'PELUCURE';
                }
                it.tipe = it.tipe || '-';
                it.spesifikasi = it.spesifikasi || it.tipe || '-';
                it.negaraAsal = resolveCountryCode(it.negaraAsal || it.countryOfOrigin || parsedData.pengirimCountry, parsedData.pengirimCountry || 'JP - JAPAN');
                it.countryOfOrigin = it.negaraAsal;

                it.kondisi = it.kondisi || 'Barang Baru';
                it.kategori = it.kategori || '4 - BAHAN BAKU';
                it.asal = it.asal || '1 - SEPENUHNYA DIPEROLEH DAN/ATAU DIPRODUKSI DI LUAR DAERAH PABEAN (WHOLLY OBTAINED)';

                const qVal = cleanNum(it.quantity) ?? cleanNum(it.jumlahDanSatuanBarang) ?? 1;
                it.quantity = qVal;
                it.satuanBarang = it.satuanBarang || (it.jumlahDanSatuanBarang ? String(it.jumlahDanSatuanBarang).replace(/[0-9.,]/g, '').trim().toUpperCase() : 'PCE') || 'PCE';
                it.packageUnit = it.satuanBarang;
                it.jumlahDanSatuanBarang = `${it.quantity} ${it.satuanBarang}`;

                it.kemasanQty = cleanNum(it.kemasanQty) ?? cleanNum(it.kemasan) ?? 1;
                it.kemasanJenis = it.kemasanJenis || packCode;
                it.kemasan = it.kemasan || `${it.kemasanQty} ${it.kemasanJenis.split(' ')[0]}`;
                it.beratBersih = cleanNum(it.beratBersih) ?? 0;
                it.beratKotor = cleanNum(it.beratKotor) ?? 0;
                it.volume = cleanNum(it.volume) ?? 0.00;

                const itAmt = cleanNum(it.amount) ?? cleanNum(it.fob) ?? cleanNum(it.cifUsd) ?? 0;
                it.amount = itAmt;
                it.fob = itAmt;
                it.amountFob = itAmt;
                it.biayaTambahan = cleanNum(it.biayaTambahan) ?? 0.00;

                // Hitung harga satuan per unit
                it.hargaSatuan = (qVal > 0) ? parseFloat((itAmt / qVal).toFixed(4)) : itAmt;

                // Proporsi freight & insurance per item
                const prop = (totalItemFob > 0) ? (itAmt / totalItemFob) : (1 / parsedData.items.length);
                const itFreight = cleanNum(it.freight) ?? parseFloat((totalFreight * prop).toFixed(2));
                const itIns = cleanNum(it.asuransi) ?? parseFloat((totalInsurance * prop).toFixed(2));
                it.freight = itFreight;
                it.asuransi = itIns;
                it.cifUsd = cleanNum(it.cifUsd) ?? parseFloat((itAmt + itFreight + itIns).toFixed(2));
                it.cifRupiah = Math.round(it.cifUsd * exchangeRate);

                it.tarifBm = cleanNum(it.tarifBm) !== null ? cleanNum(it.tarifBm) : 5.0;
                it.tarifPpn = cleanNum(it.tarifPpn) !== null ? cleanNum(it.tarifPpn) : 11.0;
                it.tarifPph = cleanNum(it.tarifPph) !== null ? cleanNum(it.tarifPph) : 2.5;
                it.lartas = it.lartas || (it.isLartas ? 'terkena' : 'tidak');
            });
        }
        if (parsedData.safeCheck) {
            console.log("\n=======================================================");
            console.log("             HASIL SAFECHECK DOKUMEN                   ");
            console.log("=======================================================");
            if (parsedData.safeCheck.isRelated) {
                console.log(` STATUS : [VALID / SALING BERHUBUNGAN]`);
                console.log(` Skor Keyakinan : ${parsedData.safeCheck.confidenceScore || 100}%`);
            } else {
                console.warn(` PERINGATAN : [TIDAK BERHUBUNGAN / ADA DOKUMEN ASING]`);
                console.warn(` Skor Keyakinan : ${parsedData.safeCheck.confidenceScore || 0}%`);
            }
            console.log(` Ringkasan      : ${parsedData.safeCheck.summary}`);
            if (parsedData.safeCheck.matchedIdentifiers && parsedData.safeCheck.matchedIdentifiers.length > 0) {
                console.log(` Indikator Cocok:`);
                parsedData.safeCheck.matchedIdentifiers.forEach(m => console.log(`   - ${m}`));
            }
            if (parsedData.safeCheck.discrepanciesOrWarnings && parsedData.safeCheck.discrepanciesOrWarnings.length > 0) {
                console.warn(` Temuan Selisih / Catatan:`);
                parsedData.safeCheck.discrepanciesOrWarnings.forEach(w => console.warn(`   ! ${w}`));
            }
            console.log("=======================================================\n");

            onProgress({
                step: 'safecheck',
                status: 'done',
                message: `SafeCheck: ${parsedData.safeCheck.isRelated ? 'VALID / 1 Shipment' : 'PERINGATAN DOKUMEN'} (${parsedData.safeCheck.confidenceScore || 100}%)`,
                safeCheck: parsedData.safeCheck
            });
        }

        // Tentukan folder penyimpanan: khusus impor atau ekspor
        const isImpor = (mode && (mode.toLowerCase().includes('impor') || mode.toLowerCase().includes('pib') || mode.toLowerCase().includes('import'))) ||
            (parsedData && (parsedData.jenisDokumen === 'PIB' || parsedData.isImport));
        const subFolder = isImpor ? 'impor' : 'ekspor';
        const docPrefix = isImpor ? 'Draft_PIB_' : 'Draft_PEB_';
        const filename = `${docPrefix}${Date.now()}.json`;

        // 1. Simpan di backend-service/temp/drafts/<ekspor|impor>
        const draftsDir = path.join(__dirname, 'temp', 'drafts', subFolder);
        fs.mkdirSync(draftsDir, { recursive: true });
        const draftPath = path.join(draftsDir, filename);
        fs.writeFileSync(draftPath, JSON.stringify(parsedData, null, 2));

        // 2. Simpan juga di root workspace c:\Synthetic\drafts\<ekspor|impor> agar user mudah akses
        const rootDraftsDir = path.join(__dirname, '..', 'drafts', subFolder);
        fs.mkdirSync(rootDraftsDir, { recursive: true });
        const rootDraftPath = path.join(rootDraftsDir, filename);
        fs.writeFileSync(rootDraftPath, JSON.stringify(parsedData, null, 2));

        console.log(`Berhasil mengekstrak data! Tersimpan di: ${draftPath} dan ${rootDraftPath}`);
        onProgress({
            step: 'complete',
            status: 'done',
            message: `Ekstraksi dokumen selesai. Data disimpan di folder drafts/${subFolder}/`,
            savedFolder: `drafts/${subFolder}/`,
            filename: filename,
            subFolder: subFolder
        });
        return parsedData;

    } catch (err) {
        console.error('Error saat ekstraksi dokumen:', err.message || err);
        throw err;
    }
}

// Untuk tes lokal
if (require.main === module) {
    (async () => {
        const attachDir = path.join(__dirname, 'temp', 'attachments');
        fs.mkdirSync(attachDir, { recursive: true });
        let files = fs.readdirSync(attachDir).filter(f => f.endsWith('.pdf'));
        let targetDir = attachDir;

        if (files.length === 0) {
            const rootAttach = path.join(__dirname, '..', 'attachments');
            if (fs.existsSync(rootAttach)) {
                const rootPdfs = fs.readdirSync(rootAttach).filter(f => f.endsWith('.pdf'));
                if (rootPdfs.length > 0) {
                    files = rootPdfs;
                    targetDir = rootAttach;
                }
            }
        }

        if (files.length > 0) {
            console.log(`Ditemukan ${files.length} dokumen PDF di folder ${targetDir}.`);
            const pdfPaths = files.map(file => path.join(targetDir, file));

            // Proses SEMUA file sekaligus sebagai satu shipment
            await parseDocuments(pdfPaths, (p) => {
                if (p.status === 'done') console.log(`  -> ${p.message}`);
            });
            console.log("---------------------------------------------------");
            console.log("Proses ekstraksi multi-dokumen selesai.");
        } else {
            console.log("Tidak ada file PDF di folder temp/attachments atau attachments/ untuk dites.");
        }
    })();
}

module.exports = { parseDocuments, getAiClient, buildExtractionPrompt, applyJmsExportRules, formatJmsUraianList, parseContainersList };
