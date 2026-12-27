// Глобальные состояния
let ocrWorker = null;
let ocrWorkerPromise = null;
let barcodeDet = null;
let reviewState = null; // { qr: parsedQr|null, rows: [{name,qty,price}] }
let qrOnlyMode = false;

document.addEventListener('DOMContentLoaded', function() {
    initTesseractWorker();
    if ('BarcodeDetector' in window) {
        try {
            BarcodeDetector.getSupportedFormats().then(function(f) {
                if (f.indexOf('qr_code') !== -1) {
                    barcodeDet = new BarcodeDetector({ formats: ['qr_code'] });
                }
            }).catch(function() {});
        } catch (e) {}
    }
    setupEvents();
    loadData();
    registerServiceWorker();
});

function initTesseractWorker() {
    if (typeof Tesseract === 'undefined') {
        showError('Tesseract не загружен (нет интернета для CDN). Добавьте товары вручную.');
        return;
    }
    // Только rus: eng-модель на чеках путает кириллицу с латиницей (BORA, HHTAR)
    ocrWorkerPromise = Tesseract.createWorker('rus', 1, {
        logger: function(m) {
            var el = document.querySelector('.progress-text');
            if (!el) return;
            var p = Math.round((m.progress || 0) * 100);
            var labels = {
                'loading tesseract core': 'Загрузка OCR…',
                'initializing tesseract': 'Подготовка OCR…',
                'loading language traineddata': 'Загрузка языков OCR…',
                'initializing api': 'Подготовка OCR…',
                'recognizing text': 'Распознавание'
            };
            if (labels[m.status]) el.textContent = labels[m.status] + ' ' + p + '%';
            var bar = document.querySelector('.progress-fill');
            if (bar) bar.style.width = p + '%';
        },
        errorHandler: function(e) { console.error('Tesseract error', e); }
    }).then(function(w) {
        // PSM 6: чек — один блок текста, меньше мусорных строк от QR/картинок
        return w.setParameters({ preserve_interword_spaces: '1', tessedit_pageseg_mode: '6' }).then(function() {
            ocrWorker = w;
            return w;
        });
    }).catch(function(e) {
        console.error('Tesseract init failed', e);
        ocrWorkerPromise = null;
        showError('Не удалось инициализировать OCR (проверьте интернет). Добавьте товары вручную.');
        throw e;
    });
}

function setupEvents() {
    document.getElementById('scanReceiptBtn').addEventListener('click', function() {
        qrOnlyMode = false;
        document.getElementById('fileInput').click();
    });
    document.getElementById('scanQrBtn').addEventListener('click', function() {
        qrOnlyMode = true;
        document.getElementById('fileInput').click();
    });
    document.getElementById('fileInput').addEventListener('change', function(e) {
        var f = e.target.files[0];
        // Сброс, чтобы повторный выбор того же файла снова вызывал change
        e.target.value = '';
        if (f) processImage(f, qrOnlyMode);
    });
    document.getElementById('galleryBtn').addEventListener('click', function() {
        document.getElementById('galleryInput').click();
    });
    document.getElementById('galleryInput').addEventListener('change', function(e) {
        var f = e.target.files[0];
        e.target.value = '';
        if (f) processImage(f, false);
    });
    document.getElementById('addManualBtn').addEventListener('click', function() {
        // Пустой редактор: пользователь вбивает позиции без фото
        showReviewModal(null, null);
    });
    var themeBtn = document.getElementById('themeToggle');
    if (themeBtn) {
        var savedTheme = localStorage.getItem('receipt-scanner.theme');
        if (savedTheme === 'dark') document.body.classList.add('dark');
        themeBtn.addEventListener('click', function() {
            document.body.classList.toggle('dark');
            var isDark = document.body.classList.contains('dark');
            localStorage.setItem('receipt-scanner.theme', isDark ? 'dark' : 'light');
            themeBtn.textContent = isDark ? 'Тема: свет' : 'Тема: тёмная';
        });
    }
    document.querySelectorAll('.tab-btn').forEach(function(btn) {
        btn.addEventListener('click', function() {
            switchTab(btn.dataset.tab);
        });
    });
    var searchInput = document.getElementById('itemsSearch');
    if (searchInput) {
        searchInput.addEventListener('input', renderItems);
    }
    var receiptsSearchInput = document.getElementById('receiptsSearch');
    if (receiptsSearchInput) {
        receiptsSearchInput.addEventListener('input', renderReceipts);
    }
    document.getElementById('addCouponBtn').addEventListener('click', addCoupon);
    document.getElementById('exportCsvBtn').addEventListener('click', exportCsv);
    document.getElementById('exportJsonBtn').addEventListener('click', exportJson);
    document.getElementById('importJsonBtn').addEventListener('click', function() {
        document.getElementById('importInput').click();
    });
    document.getElementById('importInput').addEventListener('change', function(e) {
        var f = e.target.files[0];
        e.target.value = '';
        if (f) handleImportFile(f);
    });
    document.querySelector('.close-btn').addEventListener('click', closeModal);
    document.getElementById('cancelBtn').addEventListener('click', closeModal);
    document.getElementById('saveBtn').addEventListener('click', saveReceipt);
}

function processImage(file, qrOnly) {
    var reader = new FileReader();
    reader.onload = function(e) {
        var img = new Image();
        img.onload = function() {
            showProgress(true);
            // OCR запускается только если не в режиме «только QR»; ждём готовности воркера
            var ocrP = (qrOnly || !ocrWorkerPromise) ? Promise.resolve(null)
                : ocrWorkerPromise.then(function() { return recognizeCanvas(preprocessForOcr(img)); }).catch(function(e) { console.error('OCR error', e); return null; });
            var qrP = detectQR(img).catch(function() { return null; });
            Promise.all([ocrP, qrP]).then(function(results) {
                showReviewModal(results[0], results[1]);
                showProgress(false);
            }).catch(function(err) {
                console.error(err);
                showError('Ошибка обработки изображения.');
                showProgress(false);
            });
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}

function showProgress(show) {
    var el = document.getElementById('ocrProgress');
    if (el) el.style.display = show ? 'block' : 'none';
}

function recognizeCanvas(canvas) {
    if (!ocrWorker) return Promise.reject(new Error('OCR не готов'));
    return new Promise(function(resolve, reject) {
        canvas.toBlob(function(blob) {
            if (!blob) { reject(new Error('Не удалось подготовить изображение')); return; }
            ocrWorker.recognize(blob).then(function(res) { resolve(res.data.text); }, reject);
        }, 'image/jpeg', 0.95);
    });
}

// Подготовка фото для OCR: масштаб, оттенки серого, растяжка контраста
function preprocessForOcr(img) {
    var w0 = img.naturalWidth || img.width;
    var h0 = img.naturalHeight || img.height;
    var maxSide = 2600, minSide = 1800;
    var max0 = Math.max(w0, h0);
    var scale = Math.min(1, maxSide / max0);
    if (max0 * scale < minSide) scale = minSide / max0;
    var w = Math.round(w0 * scale), h = Math.round(h0 * scale);
    var canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    var imageData = ctx.getImageData(0, 0, w, h);
    var d = imageData.data;
    var n = w * h;
    var gray = new Uint8ClampedArray(n);
    var hist = new Uint32Array(256);
    for (var i = 0, j = 0; i < d.length; i += 4, j++) {
        var g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
        gray[j] = g;
        hist[g]++;
    }
    // Границы контраста по 2% перцентилям
    var lo = 0, hi = 255, acc = 0, cut = n * 0.02;
    for (var v = 0; v < 256; v++) { acc += hist[v]; if (acc >= cut) { lo = v; break; } }
    acc = 0;
    for (var v2 = 255; v2 >= 0; v2--) { acc += hist[v2]; if (acc >= cut) { hi = v2; break; } }
    var range = Math.max(1, hi - lo);
    for (var k = 0, j2 = 0; k < d.length; k += 4, j2++) {
        var val = ((gray[j2] - lo) * 255 / range) | 0;
        if (val < 0) val = 0; else if (val > 255) val = 255;
        d[k] = val; d[k + 1] = val; d[k + 2] = val;
    }
    ctx.putImageData(imageData, 0, 0);
    return canvas;
}

function detectQR(img) {
    // BarcodeDetector, а если не нашёл — fallback на jsQR
    if (barcodeDet) {
        return detectWithBarcodeDetector(img).then(function(qr) {
            return qr || detectWithJsQR(img);
        });
    }
    return detectWithJsQR(img);
}

function detectWithBarcodeDetector(img) {
    return new Promise(function(resolve) {
        var canvas = document.createElement('canvas');
        var ctx = canvas.getContext('2d');
        // Масштабирование до ~1600px
        var maxSide = 1600;
        var w = img.width, h = img.height;
        if (w > maxSide || h > maxSide) {
            if (w > h) { h = (h / w) * maxSide; w = maxSide; }
            else { w = (w / h) * maxSide; h = maxSide; }
        }
        canvas.width = w; canvas.height = h;
        ctx.drawImage(img, 0, 0, w, h);
        barcodeDet.detect(canvas).then(function(results) {
            if (results && results.length > 0 && results[0].rawValue) {
                resolve(results[0].rawValue);
            } else {
                resolve(null);
            }
        }).catch(function() { resolve(null); });
    });
}

function detectWithJsQR(img) {
    // Возвращает Promise<string|null>
    function attempt(sourceImg, maxSide, grayscale) {
        return new Promise(function(resolve) {
            var canvas = document.createElement('canvas');
            var ctx = canvas.getContext('2d');
            var w = sourceImg.width, h = sourceImg.height;
            if (w > maxSide || h > maxSide) {
                if (w > h) { h = (h / w) * maxSide; w = maxSide; }
                else { w = (w / h) * maxSide; h = maxSide; }
            }
            canvas.width = w; canvas.height = h;
            ctx.drawImage(sourceImg, 0, 0, w, h);
            var imageData = ctx.getImageData(0, 0, w, h);
            if (grayscale) {
                var data = new Uint8ClampedArray(imageData.data.length);
                for (var i = 0; i < imageData.data.length; i += 4) {
                    var g = Math.round(imageData.data[i] * 0.299 + imageData.data[i + 1] * 0.587 + imageData.data[i + 2] * 0.114);
                    data[i] = g; data[i + 1] = g; data[i + 2] = g; data[i + 3] = imageData.data[i + 3];
                }
                imageData = new ImageData(data, w, h);
            }
            if (typeof jsQR === 'undefined') {
                resolve(null);
                return;
            }
            var code = jsQR(imageData.data, w, h);
            resolve(code ? code.data : null);
        });
    }
    return attempt(img, 1600, false).then(function(qr) {
        if (qr) return qr;
        // повтор крупнее (до 2000, чтобы не вешать телефон)
        return attempt(img, 2000, false).then(function(qr2) {
            if (qr2) return qr2;
            // оттенки серого на уменьшенном
            return attempt(img, 1600, true);
        });
    });
}

// Показ модального окна с результатами скана
function showReviewModal(ocrText, qrText) {
    var content = document.getElementById('reviewContent');
    var html = '';

    var qrData = null;
    if (qrText) {
        qrData = window.ReceiptParser.parseQrText(qrText);
    }

    // Блок метаданных из QR
    if (qrData) {
        if (qrData.isReceiptQr) {
            html += '<div class="qr-info">';
            html += '<h3>Метаданные чека (из QR)</h3>';
            html += '<div class="qr-info-item"><span>Дата:</span><span>' + escapeHtml(qrData.dateText) + '</span></div>';
            html += '<div class="qr-info-item"><span>Сумма:</span><span>' + (qrData.sum ? qrData.sum.toFixed(2) : '0') + ' ₽</span></div>';
            html += '<div class="qr-info-item"><span>ФН:</span><span>' + escapeHtml(qrData.fn) + '</span></div>';
            html += '<div class="qr-info-item"><span>ФД:</span><span>' + escapeHtml(qrData.fd) + '</span></div>';
            html += '<div class="qr-info-item"><span>ФП:</span><span>' + escapeHtml(qrData.fp) + '</span></div>';
            html += '<div class="qr-info-item"><span>Признак расчёта:</span><span>' + escapeHtml(qrData.nText) + '</span></div>';
            html += '</div>';
        } else {
            html += '<div class="error-message">QR распознан, но это не чек: ' + escapeHtml(qrText) + '</div>';
        }
    }

    // Товары из OCR
    var items = [];
    if (ocrText) {
        var parsed = window.ReceiptParser.parseReceiptText(ocrText);
        items = parsed.items;
    }
    var qrSum = (qrData && qrData.isReceiptQr && qrData.sum > 0) ? qrData.sum : null;
    if (qrSum !== null) {
        // Сумма из QR — эталон: позиция больше всего чека — явная ошибка OCR
        items = items.filter(function(it) { return it.sum <= qrSum + 0.01; });
    }
    if (items.length === 0) {
        html += '<div class="error-message">OCR не распознал товары. Добавьте их вручную.</div>';
    } else if (qrSum !== null) {
        var itemsSum = items.reduce(function(s, it) { return s + it.sum; }, 0);
        if (Math.abs(itemsSum - qrSum) > 0.02) {
            html += '<div class="error-message">Сумма товаров (' + itemsSum.toFixed(2) + ' ₽) не совпадает с суммой чека из QR (' + qrSum.toFixed(2) + ' ₽). Проверьте строки вручную.</div>';
        }
    }

    // Таблица-редактор товаров
    html += '<h3>Товары</h3>';
    html += '<table class="items-table">';
    html += '<thead><tr><th>Название</th><th>Кол-во</th><th>Цена</th><th>Сумма</th><th></th></tr></thead>';
    html += '<tbody id="itemsTableBody">';
    items.forEach(function(item, idx) {
        html += createItemRowHtml(item, idx);
    });
    if (items.length === 0) {
        // пустая строка для ручного ввода
        html += createItemRowHtml({ name: '', qty: 1, price: 0 }, items.length);
    }
    html += '</tbody></table>';
    html += '<button class="btn btn-secondary" id="addItemBtn">+ Добавить строку</button>';

    content.innerHTML = html;

    // Состояние для сохранения
    reviewState = { qr: (qrData && qrData.isReceiptQr) ? qrData : null, rows: [] };

    // Привязываем обработчики
    var tbody = document.getElementById('itemsTableBody');
    tbody.querySelectorAll('input').forEach(function(inp) {
        inp.addEventListener('input', updateRowSum);
    });
    var addBtn = document.getElementById('addItemBtn');
    if (addBtn) addBtn.addEventListener('click', addItemRow);

    // Удаление строк
    tbody.querySelectorAll('.removeRowBtn').forEach(function(btn) {
        btn.addEventListener('click', function() {
            var tr = btn.closest('tr');
            if (tr) tr.remove();
        });
    });

    // Показываем модальное окно (в HTML оно скрыто через display:none)
    document.getElementById('reviewModal').style.display = 'flex';
}

function createItemRowHtml(item, idx) {
    var name = item && item.name ? escapeHtml(String(item.name)) : '';
    var qty = (item && item.qty !== undefined) ? item.qty : 1;
    var price = (item && item.price !== undefined) ? item.price : 0;
    var sum = (item && item.sum !== undefined) ? item.sum : (qty * price);
    var html = '<tr data-idx="' + idx + '">';
    html += '<td><input type="text" class="row-name" value="' + name + '" placeholder="Название"></td>';
    html += '<td><input type="number" class="row-qty" value="' + qty + '" step="0.001" min="0" placeholder="Кол-во"></td>';
    html += '<td><input type="number" class="row-price" value="' + price + '" step="0.01" min="0" placeholder="Цена"></td>';
    html += '<td><input type="text" class="row-sum" value="' + sum.toFixed(2) + '" readonly></td>';
    html += '<td><button class="btn btn-small btn-danger removeRowBtn">Удалить</button></td>';
    html += '</tr>';
    return html;
}

function addItemRow() {
    var tbody = document.getElementById('itemsTableBody');
    if (!tbody) return;
    var tr = document.createElement('tr');
    var idx = tbody.children.length;
    tr.innerHTML = createItemRowHtml({ name: '', qty: 1, price: 0 }, idx);
    tbody.appendChild(tr);
    tr.querySelectorAll('input').forEach(function(inp) {
        inp.addEventListener('input', updateRowSum);
    });
    tr.querySelectorAll('.removeRowBtn').forEach(function(btn) {
        btn.addEventListener('click', function() {
            tr.remove();
        });
    });
}

function updateRowSum(e) {
    if (e.target.classList.contains('row-sum')) return;
    var tr = e.target.closest('tr');
    if (!tr) return;
    var qty = parseFloat(tr.querySelector('.row-qty').value) || 0;
    var price = parseFloat(tr.querySelector('.row-price').value) || 0;
    tr.querySelector('.row-sum').value = (Math.round(qty * price * 100) / 100).toFixed(2);
}

function closeModal() {
    var modal = document.getElementById('reviewModal');
    if (modal) modal.style.display = 'none';
    reviewState = null;
}

function collectRows() {
    var rows = [];
    var tbody = document.getElementById('itemsTableBody');
    if (!tbody) return rows;
    tbody.querySelectorAll('tr').forEach(function(tr) {
        var nameInput = tr.querySelector('.row-name');
        var qtyInput = tr.querySelector('.row-qty');
        var priceInput = tr.querySelector('.row-price');
        if (!nameInput || !qtyInput || !priceInput) return;
        var name = nameInput.value.trim();
        var qty = parseFloat(qtyInput.value) || 0;
        var price = parseFloat(priceInput.value) || 0;
        rows.push({ name: name, qty: qty, price: price });
    });
    return rows;
}

function saveReceipt() {
    if (!reviewState) return;
    var rows = collectRows();
    var validItems = [];
    for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (r.name && r.qty > 0 && r.price >= 0) {
            var sum = Math.round(r.qty * r.price * 100) / 100;
            if (sum > 0) {
                validItems.push({ name: r.name, qty: r.qty, price: r.price, sum: sum });
            }
        }
    }
    // Валидация: хотя бы один товар с непустым названием и суммой > 0, ИЛИ есть метаданные QR
    if (validItems.length === 0 && !reviewState.qr) {
        showError('Добавьте хотя бы один товар с непустым названием и суммой > 0, либо есть метаданные QR.');
        return;
    }
    // Сумма из QR — эталон; если QR нет, считаем по товарам
    var total;
    if (reviewState.qr && reviewState.qr.sum > 0) {
        total = reviewState.qr.sum;
    } else {
        total = validItems.reduce(function(s, it) { return s + it.sum; }, 0);
    }
    // Создаем receipt
    var db = getDB();
    var receipt = {
        id: makeId(),
        createdAt: new Date().toISOString(),
        qr: reviewState.qr,
        total: total
    };
    db.receipts.push(receipt);
    validItems.forEach(function(it) {
        db.items.push({
            id: makeId(),
            receiptId: receipt.id,
            name: it.name,
            qty: it.qty,
            price: it.price,
            sum: it.sum,
            createdAt: new Date().toISOString()
        });
    });
    saveDB(db);
    closeModal();
    loadData();
    showSuccess('Чек сохранен');
}

// Работа с базой данных localStorage
function getDB() {
    var raw = localStorage.getItem('receipt-scanner.v1');
    if (raw) {
        try {
            var db = JSON.parse(raw);
            if (!db.receipts) db.receipts = [];
            if (!db.items) db.items = [];
            if (!db.coupons) db.coupons = [];
            return db;
        } catch (e) {}
    }
    return { receipts: [], items: [], coupons: [] };
}
function saveDB(db) {
    localStorage.setItem('receipt-scanner.v1', JSON.stringify(db));
}
function makeId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

// Отрисовка вкладок
function switchTab(tab) {
    document.querySelectorAll('.tab-btn').forEach(function(b) { b.classList.toggle('active', b.dataset.tab === tab); });
    document.querySelectorAll('.tab-content').forEach(function(c) { c.classList.toggle('active', c.id === tab + 'Tab'); });
}

function loadData() {
    renderItems();
    renderReceipts();
    renderCoupons();
    renderStats();
}

function renderItems() {
    var db = getDB();
    var term = (document.getElementById('itemsSearch') || {}).value || '';
    var items = db.items.filter(function(it) {
        return term ? it.name.toLowerCase().indexOf(term.toLowerCase()) !== -1 : true;
    });
    // сортировка: новые сверху
    items.sort(function(a, b) { return new Date(b.createdAt) - new Date(a.createdAt); });
    document.getElementById('itemsCount').textContent = items.length;
    var total = 0;
    items.forEach(function(it) { total += it.sum; });
    document.getElementById('itemsTotal').textContent = total.toFixed(2) + ' ₽';
    var listEl = document.getElementById('itemsList');
    if (items.length === 0) {
        listEl.innerHTML = '<div class="empty-state">Нет товаров</div>';
        return;
    }
    var html = '';
    items.forEach(function(it) {
        var date = new Date(it.createdAt).toLocaleDateString('ru-RU');
        html += '<div class="list-item">' +
            '<div class="list-item-content">' +
            '<div class="list-item-title">' + escapeHtml(it.name) + '</div>' +
            '<div class="list-item-details">' + it.qty + ' × ' + it.price.toFixed(2) + ' = ' + it.sum.toFixed(2) + ' ₽ · ' + date + '</div>' +
            '</div>' +
            '<div class="list-item-actions"><button class="btn btn-small btn-danger" data-del-item="' + it.id + '">Удалить</button></div>' +
            '</div>';
    });
    listEl.innerHTML = html;
    listEl.querySelectorAll('[data-del-item]').forEach(function(btn) {
        btn.addEventListener('click', function() {
            if (confirm('Удалить эту позицию?')) {
                var id = btn.getAttribute('data-del-item');
                var db2 = getDB();
                db2.items = db2.items.filter(function(it) { return it.id !== id; });
                saveDB(db2);
                renderItems();
            }
        });
    });
}

function renderReceipts() {
    var db = getDB();
    var term = ((document.getElementById('receiptsSearch') || {}).value || '').trim().toLowerCase();
    var receipts = db.receipts.slice().sort(function(a, b) { return new Date(b.createdAt) - new Date(a.createdAt); });
    receipts = receipts.filter(function(rec) {
        if (!term) return true;
        var names = db.items.filter(function(it) { return it.receiptId === rec.id; })
            .map(function(it) { return it.name; }).join(' ');
        return names.toLowerCase().indexOf(term) !== -1 ||
            String(rec.total).toLowerCase().indexOf(term) !== -1 ||
            String(rec.createdAt).indexOf(term) !== -1;
    });
    var listEl = document.getElementById('receiptsList');
    if (receipts.length === 0) {
        listEl.innerHTML = '<div class="empty-state">Нет чеков</div>';
        return;
    }
    var html = '';
    receipts.forEach(function(rec) {
        var date = new Date(rec.createdAt).toLocaleString('ru-RU');
        var recItems = db.items.filter(function(it) { return it.receiptId === rec.id; });
        var hasQr = rec.qr && rec.qr.isReceiptQr;
        html += '<div class="list-item">' +
            '<div class="list-item-content">' +
            '<div class="list-item-title">' + date + ' · ' + rec.total.toFixed(2) + ' ₽</div>';
        if (hasQr) {
            html += '<div class="list-item-details">ФН: ' + escapeHtml(rec.qr.fn) + ' · ФД: ' + escapeHtml(rec.qr.fd) + '</div>';
        }
        html += '<div class="list-item-details">' + recItems.length + ' позиций</div>' +
            '<div class="list-item-details">' + recItems.map(function(it) { return escapeHtml(it.name); }).join(', ') + '</div>' +
            '</div>';
        html += '<div class="list-item-actions"><button class="btn btn-small btn-danger" data-del-receipt="' + rec.id + '">Удалить</button></div>';
        html += '</div>';
    });
    listEl.innerHTML = html;
    listEl.querySelectorAll('[data-del-receipt]').forEach(function(btn) {
        btn.addEventListener('click', function() {
            if (confirm('Удалить этот чек и все его позиции?')) {
                var id = btn.getAttribute('data-del-receipt');
                var db2 = getDB();
                db2.receipts = db2.receipts.filter(function(r) { return r.id !== id; });
                db2.items = db2.items.filter(function(it) { return it.receiptId !== id; });
                saveDB(db2);
                renderReceipts();
            }
        });
    });
}

// Купоны
function addCoupon() {
    var name = document.getElementById('couponName').value.trim();
    if (!name) {
        showError('Введите название купона');
        return;
    }
    var discountRaw = document.getElementById('couponDiscount').value;
    var discount = discountRaw === '' ? null : parseFloat(discountRaw);
    if (discount !== null && (isNaN(discount) || discount < 0)) {
        showError('Скидка должна быть числом ≥ 0');
        return;
    }
    var db = getDB();
    db.coupons.push({
        id: makeId(),
        name: name,
        number: document.getElementById('couponNumber').value.trim(),
        discount: discount,
        until: document.getElementById('couponUntil').value || '',
        used: false,
        createdAt: new Date().toISOString()
    });
    saveDB(db);
    ['couponName', 'couponNumber', 'couponDiscount', 'couponUntil'].forEach(function(id) {
        document.getElementById(id).value = '';
    });
    renderCoupons();
    showSuccess('Купон добавлен');
}

function formatCouponDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    return m ? m[3] + '.' + m[2] + '.' + m[1] : '';
}

function renderCoupons() {
    var db = getDB();
    var today = new Date();
    var todayStr = today.getFullYear() + '-' + ('0' + (today.getMonth() + 1)).slice(-2) + '-' + ('0' + today.getDate()).slice(-2);
    // Сначала действующие (ближайший срок сверху), потом использованные, потом просроченные
    var group = function(c) {
        if (c.used) return 1;
        if (c.until && c.until < todayStr) return 2;
        return 0;
    };
    var coupons = db.coupons.slice().sort(function(a, b) {
        var ga = group(a), gb = group(b);
        if (ga !== gb) return ga - gb;
        if (a.until && b.until && a.until !== b.until) return a.until < b.until ? -1 : 1;
        if (!!a.until !== !!b.until) return a.until ? -1 : 1;
        return 0;
    });
    var listEl = document.getElementById('couponsList');
    if (coupons.length === 0) {
        listEl.innerHTML = '<div class="empty-state">Нет купонов</div>';
        return;
    }
    var html = '';
    coupons.forEach(function(c) {
        var expired = c.until && c.until < todayStr;
        var used = !!c.used;
        var details = [];
        if (used) details.push('использован');
        if (c.discount !== null && c.discount !== undefined) details.push('Скидка ' + c.discount + '%');
        if (c.number) details.push('№ ' + c.number);
        if (c.until) details.push((expired ? 'просрочен ' : 'до ') + formatCouponDate(c.until));
        var titleCls = used ? ' coupon-used' : (expired ? ' coupon-expired' : '');
        html += '<div class="list-item">' +
            '<div class="list-item-content">' +
            '<div class="list-item-title' + titleCls + '">' + escapeHtml(c.name) + '</div>' +
            '<div class="list-item-details">' + escapeHtml(details.join(' · ')) + '</div>' +
            '</div>' +
            '<div class="list-item-actions">' +
            '<button class="btn btn-small btn-secondary" data-toggle-coupon="' + escapeHtml(c.id) + '">' + (used ? 'Вернуть' : 'Использован') + '</button>' +
            '<button class="btn btn-small btn-danger" data-del-coupon="' + escapeHtml(c.id) + '">Удалить</button>' +
            '</div>' +
            '</div>';
    });
    listEl.innerHTML = html;
    listEl.querySelectorAll('[data-toggle-coupon]').forEach(function(btn) {
        btn.addEventListener('click', function() {
            var id = btn.getAttribute('data-toggle-coupon');
            var db2 = getDB();
            db2.coupons.forEach(function(c) { if (c.id === id) c.used = !c.used; });
            saveDB(db2);
            renderCoupons();
        });
    });
    listEl.querySelectorAll('[data-del-coupon]').forEach(function(btn) {
        btn.addEventListener('click', function() {
            if (confirm('Удалить этот купон?')) {
                var id = btn.getAttribute('data-del-coupon');
                var db2 = getDB();
                db2.coupons = db2.coupons.filter(function(c) { return c.id !== id; });
                saveDB(db2);
                renderCoupons();
            }
        });
    });
}

// Статистика
function itemSum(it) {
    if (typeof it.sum === 'number' && isFinite(it.sum)) return it.sum;
    var qty = (typeof it.qty === 'number' && isFinite(it.qty)) ? it.qty : (parseFloat(it.qty) || 0);
    var price = (typeof it.price === 'number' && isFinite(it.price)) ? it.price : (parseFloat(it.price) || 0);
    return Math.round((qty * price) * 100) / 100;
}

function renderStats() {
    var db = getDB();
    var items = db.items || [];
    var count = 0;
    var totalSum = 0;
    var byName = {};
    var byMonth = {};
    items.forEach(function(it) {
        count++;
        var s = itemSum(it);
        totalSum += s;
        var name = (it.name || '').trim();
        if (name) {
            var key = name.toLowerCase();
            if (!byName[key]) byName[key] = { name: name, count: 0, sum: 0, min: Infinity, max: -Infinity };
            var g = byName[key];
            g.count++;
            g.sum += s;
            var p = (typeof it.price === 'number' && isFinite(it.price)) ? it.price : (parseFloat(it.price) || 0);
            if (p < g.min) g.min = p;
            if (p > g.max) g.max = p;
        }
        if (it.createdAt) {
            var d = new Date(it.createdAt);
            if (!isNaN(d.getTime())) {
                var k = ('0' + (d.getMonth() + 1)).slice(-2) + '.' + d.getFullYear();
                byMonth[k] = (byMonth[k] || 0) + s;
            }
        }
    });
    var names = Object.keys(byName).map(function(k) { return byName[k]; });
    names.sort(function(a, b) { return b.sum - a.sum; });
    names.forEach(function(g) {
        if (g.min === Infinity) g.min = 0;
        if (g.max === -Infinity) g.max = 0;
    });
    var months = Object.keys(byMonth).sort();
    var avgCheck = db.receipts.length
        ? Math.round(db.receipts.reduce(function(a, r) { return a + (typeof r.total === 'number' ? r.total : 0); }, 0) / db.receipts.length * 100) / 100
        : 0;
    var listEl = document.getElementById('statsList');
    if (!listEl) return;
    if (count === 0 && names.length === 0 && months.length === 0) {
        listEl.innerHTML = '<div class="empty-state">Нет данных для статистики</div>';
        return;
    }
    var html = '<div class="summary">Позиций: ' + count + ' · Сумма: ' + totalSum.toFixed(2) + ' ₽ · Средний чек: ' + avgCheck.toFixed(2) + ' ₽</div>';
    if (names.length > 0) {
        html += '<div class="list">';
        names.forEach(function(g) {
            html += '<div class="list-item">' +
                '<div class="list-item-content">' +
                '<div class="list-item-title">' + escapeHtml(g.name) + '</div>' +
                '<div class="list-item-details">' + g.count + ' ' + (g.count === 1 ? 'позиция' : 'позиций') + ' · сумма ' + g.sum.toFixed(2) + ' ₽ · min ' + g.min.toFixed(2) + ' ₽ · max ' + g.max.toFixed(2) + ' ₽</div>' +
                '</div>' +
                '</div>';
        });
        html += '</div>';
    }
    if (months.length > 0) {
        html += '<div class="list">';
        months.forEach(function(k) {
            html += '<div class="list-item">' +
                '<div class="list-item-content">' +
                '<div class="list-item-title">' + escapeHtml(k) + '</div>' +
                '<div class="list-item-details">сумма ' + byMonth[k].toFixed(2) + ' ₽</div>' +
                '</div>' +
                '</div>';
        });
        html += '</div>';
    }
    listEl.innerHTML = html;
}

// Экспорт
function exportCsv() {
    var db = getDB();
    if (!db.items || db.items.length === 0) { showError('Нет данных для экспорта'); return; }
    var rows = db.items.map(function(it) {
        var rec = db.receipts.find(function(r) { return r.id === it.receiptId; });
        var date = new Date(it.createdAt).toLocaleDateString('ru-RU');
        var chk = rec ? 'Чек #' + rec.id.slice(-4) : '';
        return [date, chk, it.name, it.qty, it.price.toFixed(2), it.sum.toFixed(2)].join(';');
    });
    var csv = '\uFEFF' + 'Дата;Чек;Товар;Кол-во;Цена;Сумма\n';
    csv += rows.join('\n');
    download(csv, 'receipts.csv', 'text/csv;charset=utf-8');
}

function exportJson() {
    var db = getDB();
    download(JSON.stringify(db, null, 2), 'receipts.json', 'application/json');
}

function handleImportFile(file) {
    var reader = new FileReader();
    reader.onload = function() { importBackup(String(reader.result || '')); };
    reader.onerror = function() { showError('Не удалось прочитать файл'); };
    reader.readAsText(file);
}

function importBackup(text) {
    var incoming;
    try { incoming = JSON.parse(text); } catch (e) { showError('Не удалось прочитать JSON'); return; }
    if (!incoming || typeof incoming !== 'object' ||
        (!Array.isArray(incoming.receipts) && !Array.isArray(incoming.items) && !Array.isArray(incoming.coupons))) {
        showError('Это не файл резервной копии');
        return;
    }
    var res = mergeBackup(getDB(), incoming);
    saveDB(res.db);
    loadData();
    showSuccess('Импорт завершён. Добавлено записей: ' + res.added);
}

function mergeBackup(current, incoming) {
    var db = {
        receipts: (current.receipts || []).slice(),
        items: (current.items || []).slice(),
        coupons: (current.coupons || []).slice()
    };
    var added = 0;
    var now = new Date().toISOString();
    var str = function(v) { return typeof v === 'string' ? v : ''; };
    var num = function(v) { return typeof v === 'number' && isFinite(v) ? v : null; };
    var addUnique = function(list, obj) {
        if (!list.some(function(x) { return x.id === obj.id; })) {
            list.push(obj);
            added++;
        }
    };
    (Array.isArray(incoming.receipts) ? incoming.receipts : []).forEach(function(r) {
        if (!r || typeof r !== 'object' || !str(r.id)) return;
        var total = num(r.total);
        if (total === null || total < 0) return;
        addUnique(db.receipts, {
            id: r.id,
            createdAt: typeof r.createdAt === 'string' ? r.createdAt : now,
            qr: (r.qr && typeof r.qr === 'object') ? r.qr : null,
            total: total
        });
    });
    // Товар без своего чека (после слияния) — мусор
    var receiptIds = {};
    db.receipts.forEach(function(r) { receiptIds[r.id] = true; });
    (Array.isArray(incoming.items) ? incoming.items : []).forEach(function(it) {
        if (!it || typeof it !== 'object' || !str(it.id)) return;
        var name = str(it.name).trim();
        var qty = num(it.qty), price = num(it.price), sum = num(it.sum);
        if (!name || qty === null || qty <= 0 || price === null || price < 0 || sum === null || sum < 0) return;
        if (!receiptIds[str(it.receiptId)]) return;
        addUnique(db.items, {
            id: it.id,
            receiptId: str(it.receiptId),
            name: name,
            qty: qty,
            price: price,
            sum: sum,
            createdAt: typeof it.createdAt === 'string' ? it.createdAt : now
        });
    });
    (Array.isArray(incoming.coupons) ? incoming.coupons : []).forEach(function(c) {
        if (!c || typeof c !== 'object' || !str(c.id)) return;
        var name = str(c.name).trim();
        if (!name) return;
        var discount = num(c.discount);
        if (discount !== null && discount < 0) discount = null;
        addUnique(db.coupons, {
            id: c.id,
            name: name,
            number: str(c.number),
            discount: discount,
            until: /^\d{4}-\d{2}-\d{2}$/.test(str(c.until)) ? c.until : '',
            used: !!c.used,
            createdAt: typeof c.createdAt === 'string' ? c.createdAt : now
        });
    });
    return { db: db, added: added };
}

function download(content, filename, mime) {
    var blob = new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// Service Worker регистрация (только http/https)
function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    var proto = window.location.protocol;
    if (proto !== 'http:' && proto !== 'https:') return;
    var hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', function() {
        // Новый SW взял управление — перезагружаем страницу один раз, чтобы применить обновление
        if (hadController) window.location.reload();
    });
    navigator.serviceWorker.register('sw.js').catch(function(e) { console.log('SW error', e); });
}

// Сообщения от Service Worker (share target): {type:'share-file', file}
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function(event) {
        var data = event.data;
        if (data && data.type === 'share-file') {
            if (data.file) processImage(data.file, false);
        }
    });
}

// Вспомогательные функции отображения
function showError(msg) {
    var div = document.createElement('div');
    div.className = 'error-message';
    div.textContent = msg;
    document.querySelector('.app-main').prepend(div);
    setTimeout(function() { if (div.parentNode) div.parentNode.removeChild(div); }, 5000);
}
function showSuccess(msg) {
    var div = document.createElement('div');
    div.className = 'success-message';
    div.textContent = msg;
    document.querySelector('.app-main').prepend(div);
    setTimeout(function() { if (div.parentNode) div.parentNode.removeChild(div); }, 3000);
}
function escapeHtml(s) {
    // Экранируем и кавычки — значения попадают в атрибуты value="..."
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
