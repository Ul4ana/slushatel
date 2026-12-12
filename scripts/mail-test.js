#!/usr/bin/env node
'use strict';

/* Проверка почты: npm run mail-test -- твоя-почта@mail.ru */

require('dotenv').config();
const { sendCode, mailStatus, mailBalance, providerLabel } = require('../mailer');

const to = process.argv[2];
const code = String(Math.floor(100000 + Math.random() * 900000));

(async () => {
  const s = mailStatus();
  console.log('\n  Провайдер:', providerLabel(s.provider));
  console.log('  От кого:  ', s.from || 'не задан');

  if (!s.ok && !s.devFallback) {
    console.log('\n  ✘ Почта не настроена. Заполни NOTISEND_API_KEY и MAIL_FROM в .env\n');
    process.exit(1);
  }
  if (!to) {
    console.log('\n  Укажи, куда отправить: npm run mail-test -- твоя-почта@mail.ru\n');
    process.exit(1);
  }

  const balance = await mailBalance();
  if (balance && balance.tariff) {
    console.log('  Подписчиков доступно:', balance.tariff.subscribers.available, 'из', balance.tariff.subscribers.total);
  } else if (balance && balance.error) {
    console.log('  Баланс не прочитан:', balance.error);
  }

  console.log('\n  Отправляем тестовый код на', to, '...');
  try {
    const info = await sendCode(to, code, 15);
    console.log('  ✔ Отправлено через', info.provider);
    if (info.dev) console.log('  Код (почта не настроена):', code);
    else console.log('  Проверь входящие и папку «Спам». Код:', code);
  } catch (e) {
    console.log('  ✘', e.message);
    process.exit(1);
  }
  console.log('');
})();
