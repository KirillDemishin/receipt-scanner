window.ReceiptParser = {
    parseReceiptText: function(text) {
        if (!text || typeof text !== 'string') return { items: [], total: null };

        // Нормализация: trim, схлопнуть пробелы, заменить '−'/'—' на '-'
        // + правка типичных ошибок OCR (латиница-двойник в русском слове, O/З в числе)
        const lat2cyr = { A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', R: 'Р', T: 'Т', X: 'Х', Y: 'У', a: 'а', c: 'с', e: 'е', o: 'о', p: 'р', x: 'х', y: 'у' };
        const fixOcrToken = function(tok) {
            // токен только из цифр/букв-двойников: "9O" → "90", "В5.В2" → "85.82"
            if (/\d/.test(tok) && /^[0-9OoОоЗзВвBb.,]+$/.test(tok) && /[OoОоЗзВвBb]/.test(tok)) {
                return tok.replace(/[OoОо]/g, '0').replace(/[Зз]/g, '3').replace(/[ВвBb]/g, '8');
            }
            const cyr = (tok.match(/[А-Яа-яЁё]/g) || []).length;
            const lat = (tok.match(/[A-Za-z]/g) || []).length;
            if (cyr >= 2 && lat > 0 && cyr > lat) {
                return tok.replace(/[A-Za-z]/g, function(ch) { return lat2cyr[ch] || ch; });
            }
            return tok;
        };
        const lines = text
            .split('\n')
            .map(function(l) { return l.trim(); })
            .filter(function(l) { return l.length > 0; })
            .map(function(l) { return l.replace(/[-−–—]/g, '-').replace(/\s+/g, ' ').replace(/[A-Za-zА-Яа-яЁё0-9]+/g, fixOcrToken); });

        // Извлечение итога (последнее число в строке с итогом)
        const total = this.extractTotal(lines);

        // Фильтрация строк по стоп-словам
        const filtered = this.filterStopWords(lines);

        // Парсинг товаров
        const items = this.parseItems(filtered, total);

        return { items: items, total: total };
    },

    parseQrText: function(text) {
        if (!text || typeof text !== 'string') {
            return { raw: text, isReceiptQr: false };
        }

        // Ищем query-часть
        let queryText = null;
        let urlValue = null;

        // Если в строке есть '?', разбираем как URL
        if (text.indexOf('?') !== -1) {
            try {
                const url = new URL(text);
                queryText = url.search.startsWith('?') ? url.search.substring(1) : url.search;
                urlValue = url.toString();
            } catch (e) {
                // не URL
            }
        }

        // Если строка состоит из параметров key=value&key=value
        if (queryText === null) {
            if (/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(text)) {
                queryText = text;
            } else {
                return { raw: text, isReceiptQr: false };
            }
        }

        // Заменяем &amp; на &
        const cleaned = queryText.replace(/&amp;/g, '&');
        const params = new URLSearchParams(cleaned);

        // Проверка обязательных параметров
        const hasFn = params.has('fn');
        const hasFd = params.has('i');
        const hasFp = params.has('fp');
        const hasSum = params.has('s');
        if (!hasFn || !hasFd || !hasFp || !hasSum) {
            return { raw: text, isReceiptQr: false };
        }

        const t = params.get('t');
        const s = params.get('s');
        const fn = params.get('fn');
        const i = params.get('i');
        const fp = params.get('fp');
        const n = params.get('n');

        let sum = 0;
        if (s) sum = parseFloat(s.replace(',', '.'));

        // Форматирование даты
        const dateText = this.formatQrDate(t);

        return {
            raw: text,
            isReceiptQr: true,
            t: t,
            dateText: dateText,
            sum: sum,
            fn: fn,
            fd: i,
            fp: fp,
            n: n,
            nText: this.getPaymentTypeText(n),
            url: urlValue
        };
    },

    // Списки стоп-слов
    stopWords: ['итог', 'итого', 'всего', 'подытог', 'к оплате', 'оплата', 'сумма', 'включая', 'налог',
        'безналич', 'наличн', 'получено', 'сдача', 'карт', 'карта', 'картой', 'мир', 'visa', 'mastercard',
        'эквайринг', 'платежн', 'терминал', 'ндс', 'без ндс', 'сно', 'система налогообложения', 'кассир',
        'продавец', 'смена', 'чек', 'фн', 'фд', 'фп', 'рн ккт', 'зн ккт', 'ккт', 'инн', 'кпп',
        'офд', 'адрес', 'место расчетов', 'сайт', 'nalog', 'www\\.', 'тел', 'e-mail', 'кредит', 'credit',
        'одобрено', 'дебет', 'сбербанк', 'приход', 'расход', 'возврат', 'спасибо', 'добро пожаловать',
        'ждем вас', 'приходите', 'скидка', 'акция', 'подарок', 'ваш чек', 'qr'],
    totalPatterns: ['итог', 'итого', 'всего', 'подытог', 'к оплате', 'оплата'],

    extractTotal: function(lines) {
        let total = null;
        for (let line of lines) {
            for (let pat of this.totalPatterns) {
                if (line.toLowerCase().indexOf(pat.toLowerCase()) !== -1) {
                    // найдем все числа в строке
                    const nums = line.match(/-?\d+(?:[.,]\d+)?/g);
                    if (nums && nums.length > 0) {
                        // последнее число
                        const val = parseFloat(nums[nums.length - 1].replace(',', '.'));
                        if (!isNaN(val)) total = val;
                    }
                }
            }
        }
        return total;
    },

    filterStopWords: function(lines) {
        // Границы слова: «карт» не должен выкидывать «Картофель», «мир» — «Миринду»
        const stopRe = new RegExp(this.stopWords.map(function(w) {
            const left = /^[a-zа-яё0-9]/i.test(w) ? '(?:^|[^a-zа-яё0-9])' : '';
            const right = /[a-zа-яё0-9]$/i.test(w) ? '(?![a-zа-яё0-9])' : '';
            return left + w + right;
        }).join('|'), 'i');
        const result = [];
        for (let line of lines) {
            const clean = line.replace(/^\s*\|\s*/, '');
            // строки < 3 символов
            if (clean.length < 3) continue;
            // маркировка/штрихкоды: [+], [M+], [H+] и т.п.
            if (/^\[/.test(clean)) continue;
            // из одних цифр/знаков
            if (/^[\d.,\s]+$/.test(clean)) continue;
            // даты вида 26.12.2023 или 2024-12-26
            if (/^\d{2}[./]\d{2}[./]\d{2,4}$/.test(clean)) continue;
            // телефоны (10+ знаков)
            if (/^[\d\s()+\-]{10,}$/.test(clean)) continue;
            // длинные числа (10+ цифр)
            if (/\d{10,}/.test(clean)) continue;
            // содержит стоп-слово
            if (stopRe.test(clean)) continue;
            result.push(clean);
        }
        return result;
    },

    parseItems: function(lines, total) {
        const items = [];
        let pendingName = null; // название товара, под которым идёт строка «цена*кол-во =сумма»

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];

            // Адресные строки («... Пер., д. 494», «ул. ...») не товар
            if (/(?:^|[\s,])д\.\s*\d|(?:^|[\s,.])(?:пер|ул|просп|пр-т|обл|город|россия|индекс|г)\./i.test(line)) {
                pendingName = null;
                continue;
            }

            // Шаблон a: name ... qty [КГ|ШТ|...] x price [sum]
            // Примеры: "Хлеб 1 x 100.00 =100.00", "Пакет 1 шт x 5.00 5.00",
            // "КАРТОФЕЛЬ ФАС. КГ НДС10% 2.452КГ X 54.99 134.84"
            let m = line.match(/^(.+?)\s+(\d+(?:[.,]\d+)?)\s*[а-яa-z]{0,4}\.?\s*[xх*×]\s*(\d+(?:[.,]\d+)?)(?:\s*=?\s*(\d+(?:[.,]\d+)?))?\s*[-=]*\s*$/i);
            if (m) {
                const name = m[1];
                const qty = parseFloat(m[2].replace(',', '.'));
                const price = parseFloat(m[3].replace(',', '.'));
                let sum = m[4] ? parseFloat(m[4].replace(',', '.')) : null;
                const item = this.makeItem(name, qty, price, sum);
                if (item) items.push(item);
                pendingName = null;
                continue;
            }

            // Шаблон a2 (OCR-шум): name ... qty[КГ|МГ|0Т.] Х [-—] price sum
            // Примеры: "ХЛЕЬ ... 1.000МГ. Х — 79.99 19.99", "КАРТОФЕЛЬ ... 2,.452КГ Х 54.99 134,84"
            m = line.match(/^(.+?)\s+(\d+(?:[.,]+\d+)*)\s*[а-яa-z]{0,4}\.?\s*[xх×*]+\s*[-—–=]*\s*(\d+(?:[.,]\d+)?)\s+(\d+(?:[.,]\d+)?)\s*$/i);
            if (m) {
                const item = this.makeItem(m[1], this.toNum(m[2]), this.toNum(m[3]), this.toNum(m[4]));
                if (item) items.push(item);
                pendingName = null;
                continue;
            }

            // Шаблон b2: [name ...] price * qty [ЕД.] [=] sum — товар на строке выше
            // Примеры: "334.32*0.764 ШТ. =255.42", "85.82*1 Ш. — =85.82"
            m = line.match(/^([^\d]*?)(\d+(?:[.,]\d+)?)\s*[*xх×]\s*(\d+(?:[.,]\d+)?)\s*[а-яa-z]{0,4}\.?\s*[\s\-—–=]*(\d+(?:[.,]\d+)?)\s*$/i);
            if (m) {
                const name = /[а-яёa-z]/i.test(m[1]) ? m[1] : (pendingName || '');
                const item = this.makeItem(name, this.toNum(m[3]), this.toNum(m[2]), this.toNum(m[4]));
                if (item) items.push(item);
                pendingName = null;
                continue;
            }

            // Шаблон b3 (OCR-шум «%!» вместо «*1»): "48.90%! Ш. — =48.00"
            m = line.match(/^([^\d]*?)(\d+(?:[.,]\d+)?)\s*[%!]{1,2}\s*[а-яa-z]{0,3}\.?\s*[\s\-—–=]*(\d+(?:[.,]\d+)?)\s*$/i);
            if (m) {
                const name = /[а-яёa-z]/i.test(m[1]) ? m[1] : (pendingName || '');
                const item = this.makeItem(name, 1, this.toNum(m[2]), this.toNum(m[3]));
                if (item) items.push(item);
                pendingName = null;
                continue;
            }

            // Шаблон b: [name ...] price * qty [= sum]
            // Пример: "99.90*1.000 =99.90", "Товар 99.90*1.000 =99.90"
            m = line.match(/^(.*?)(\d+(?:[.,]\d+)?)\s*\*\s*(\d+(?:[.,]\d+)?)(?:\s*=\s*(\d+(?:[.,]\d+)?))?\s*$/);
            if (m) {
                const name = m[1].replace(/\s+$/, '');
                const price = parseFloat(m[2].replace(',', '.'));
                const qty = parseFloat(m[3].replace(',', '.'));
                let sum = m[4] ? parseFloat(m[4].replace(',', '.')) : null;
                const item = this.makeItem(name, qty, price, sum);
                if (item) items.push(item);
                pendingName = null;
                continue;
            }

            // Шаблон c: name ... sum (последнее число - сумма)
            m = line.match(/^(.+?)\s+(\d+(?:[.,]\d+)?)\s*[-=]*\s*$/);
            if (m && /[а-яёa-z]/i.test(m[1])) {
                const name = m[1].trim();
                const sum = parseFloat(m[2].replace(',', '.'));
                const item = this.makeItem(name, 1, sum, sum);
                if (item) items.push(item);
                pendingName = null;
                continue;
            }

            // Вертикальный формат: строка-название, далее строки qty / sum
            if (i < lines.length - 2) {
                // Следующие две строки: одна с qty (число), одна с суммой
                const l1 = lines[i + 1];
                const l2 = lines[i + 2];
                // проверяем, что l1 - число (возможно с x), l2 - число или число = число
                if (/^\d+(?:[.,]\d+)?\s*[xх*]?\s*$/.test(l1) && /^\d+(?:[.,]\d+)?\s*(?:=\s*\d+(?:[.,]\d+)?)?$/.test(l2)) {
                    const qty = parseFloat(l1.replace(/[^0-9.,]/g, ''));
                    const sumMatch = l2.match(/(\d+(?:[.,]\d+)?)/);
                    if (sumMatch) {
                        const sum = parseFloat(sumMatch[1].replace(',', '.'));
                        const item = this.makeItem(line, qty, sum / qty, sum);
                        if (item) {
                            items.push(item);
                            i += 2; // пропускаем использованные строки
                            pendingName = null;
                            continue;
                        }
                    }
                }
            }

            // Строка-название для следующей строки «цена*кол-во =сумма» (служебное «ТОВАР» пропускаем)
            if (/[а-яёa-z]/i.test(line) && !/^товар$/i.test(line.trim())) {
                if (/^\d/.test(line) && !/^\d{1,2}\s+[А-ЯЁA-Zа-яёa-z]/i.test(line)) {
                    // перенос названия, напр. "170Г/12", или мусорная строка — дописываем
                    pendingName = pendingName ? pendingName + ' ' + line : line;
                } else {
                    pendingName = line;
                }
            }
        }

        // Итог OCR часто искажён (напр. «ОПЛАТА ... 90»), поэтому по нему не отсеиваем:
        // мусор отсекает приложение по сумме из QR, когда он есть
        return items;
    },

    toNum: function(s) {
        // "2,.452" → 2.452 (OCR путает разделители)
        return parseFloat(String(s).replace(/,/g, '.').replace(/\.{2,}/g, '.'));
    },

    makeItem: function(name, qty, price, sum) {
        // Валидация: qty > 0, price >= 0
        if (isNaN(qty) || isNaN(price)) return null;
        if (qty <= 0 || price < 0) return null;

        // Если сумма не задана или не сходится с qty*price, пересчитываем
        if (sum === null || sum === undefined || isNaN(sum) || Math.abs(qty * price - sum) > 0.02) {
            sum = Math.round(qty * price * 100) / 100;
        }
        if (sum <= 0) return null;

        name = this.cleanName(name);

        // Пустое имя допустимо (шаблон b без имени)
        return { name: name, qty: qty, price: price, sum: sum };
    },

    cleanName: function(name) {
        return (name || '')
            .replace(/^\s*\|\s*/, '')
            // НДС10%, НдС22%, НДС1О% (буква О вместо 0) и прочие OCR-варианты
            .replace(/Н[А-ЯA-Z]{0,4}[0-9OОЗ]{1,3}\s*%/gi, ' ')
            // «НАС103», «НДС1О» без % — OCR путает НДС10%
            .replace(/\s(?:НД[СC]|НА[СC]|Н[СC])\s*[0-9OОЗ]{1,3}\s*%?\s*$/gi, ' ')
            // мусорный код / номер позиции в начале строки: "12 ...", "1 САХАР ..."
            .replace(/^\d{2,5}\s+(?=[А-ЯЁA-Z])/, '')
            .replace(/^\d{1,2}\s+(?=[А-ЯЁA-Zа-яёa-z])/, '')
            .replace(/[\d\s]*[xх*=]+[\d\s.]*$/i, '')
            .replace(/^[\s|.,:;\-]+|[\s|.,:;\-]+$/g, '')
            .replace(/\s+/g, ' ');
    },

    formatQrDate: function(t) {
        if (!t) return '';
        // YYYYMMDDTHHMM или YYYYMMDDTHHMMSS
        const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(?:\d{2})?$/.exec(String(t).trim());
        if (!m) return '';
        return m[3] + '.' + m[2] + '.' + m[1] + ' ' + m[4] + ':' + m[5];
    },

    getPaymentTypeText: function(n) {
        const map = { '1': 'Приход', '2': 'Возврат прихода', '3': 'Расход', '4': 'Возврат расхода' };
        return map[n] || n || '';
    }
};
