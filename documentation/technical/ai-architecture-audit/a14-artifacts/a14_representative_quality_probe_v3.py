"""Predeclared representative-style relevance probe v3 for the A14 retrieval prototype.

V3 preserves the v2 corpus but fixes methodological defects found in independent review:
immutable provenance, PostgreSQL backend attribution, stable-repeat accounting, coherent
multi-answer ambiguity labels, isolated service state, cleanup in finally, and explicit
negative exact-identifier controls. It is still same-agent curated synthetic data, not
production data or independent human relevance annotation. Acceptance criteria are declared
in this file before the first v3 execution and must not be changed after measurements.
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import statistics
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlparse

import psycopg
import sqlalchemy as sa
from sqlalchemy.orm import Session

ROOT = Path(__file__).resolve().parents[4]
WEB = ROOT / "WEB-itinvent"
sys.path.insert(0, str(WEB))
os.environ["APP_ENV"] = "development"
os.environ["JWT_SECRET_KEY"] = "a14-representative-quality-not-production"
_PROBE_SERVICE_TMP = tempfile.TemporaryDirectory(prefix="a14-quality-v3-")
_PROBE_APP_DB = Path(_PROBE_SERVICE_TMP.name) / "app-service-state.db"
os.environ["APP_DATABASE_URL"] = "sqlite:///" + _PROBE_APP_DB.as_posix()
SCRIPT_SHA256_AT_STARTUP = hashlib.sha256(Path(__file__).resolve().read_bytes()).hexdigest()

from backend.ai_chat import retrieval as retrieval_module
from backend.ai_chat import retrieval_interface as retrieval_interface_module
from backend.appdb import db as appdb_db_module
from backend.appdb.models import AppAiKbChunk, AppAiKbDocument, AppBase

RETRIEVAL_MODULE_SHA256 = hashlib.sha256(Path(retrieval_module.__file__).resolve().read_bytes()).hexdigest()
RETRIEVAL_INTERFACE_SHA256 = hashlib.sha256(Path(retrieval_interface_module.__file__).resolve().read_bytes()).hexdigest()

REPEATS = 3
ACCEPTANCE = {
    "positive_hit_at_1_min": 0.9,
    "positive_hit_at_3_min": 0.95,
    "natural_hit_at_1_min": 0.95,
    "morphology_hit_at_1_min": 0.8,
    "typo_hit_at_1_min": 0.6,
    "typo_hit_at_3_min": 0.8,
    "ranking_hit_at_1_min": 1.0,
    "negative_false_positive_max": 0,
    "critical_exact_hit_at_1_min": 1.0,
    "unstable_order_cases_max": 0,
    "postgres_fallback_calls_max": 0,
    "diagnostic_cases_counted_in_acceptance": False,
    "declared_before_measurement": True,
}

# id, title, summary, tags, body. Bodies are concise but intentionally varied.
ARTICLES = [
    ("vpn-setup", "Настройка VPN для удалённой работы", "Установка и первичное подключение корпоративного VPN-клиента.", ["vpn", "удаленная работа"], "Скачайте VPN-клиент с корпоративного портала, установите профиль организации, проверьте сертификат и подключитесь только при рабочей учетной записи."),
    ("vpn-certificate", "Продление сертификата VPN", "Что делать при истечении сертификата VPN.", ["vpn", "сертификат"], "Если VPN сообщает об истекшем сертификате, не удаляйте профиль. Запросите перевыпуск сертификата и импортируйте новый файл в клиент."),
    ("vpn-linux", "VPN на Linux", "Ограниченная поддержка Linux-клиентов.", ["vpn", "linux"], "Для Linux используется отдельный экспериментальный профиль. Перед настройкой согласуйте доступ с информационной безопасностью."),
    ("wifi-office", "Подключение к корпоративному Wi-Fi офиса", "Диагностика подключения ноутбука к офисной беспроводной сети.", ["wifi", "сеть"], "Выберите корпоративную сеть Wi-Fi, введите доменные имя пользователя и пароль, примите сертификат и проверьте получение адреса в офисном VLAN."),
    ("wifi-guest", "Гостевой Wi-Fi для посетителей", "Порядок предоставления временного беспроводного доступа гостям.", ["wifi", "гостевой доступ"], "Гостевой Wi-Fi предназначен только для посетителей. Доступ оформляется через reception и не дает доступа к внутренним ресурсам."),
    ("wifi-dormitory", "Wi-Fi в общежитии", "Отдельная сеть для общежития.", ["wifi", "общежитие"], "Сеть общежития обслуживается отдельным контуром и не использует корпоративный сертификат офиса."),
    ("vacation-form", "Форма заявления на отпуск", "Актуальный бланк заявления на ежегодный отпуск.", ["отпуск", "форма", "кадры"], "Скачайте форму заявления, заполните период отпуска, подпишите документ и передайте руководителю и кадровой службе."),
    ("vacation-policy", "Правила планирования отпусков", "Когда и как согласовывать график отпусков.", ["отпуск", "кадры"], "График отпусков согласуется с руководителем подразделения. Форма заявления прикладывается только после утверждения дат."),
    ("cartridge-replacement", "Замена картриджа в принтере", "Безопасная замена пустого картриджа и проверка печати.", ["картридж", "принтер"], "Выключите принтер, извлеките пустой картридж, удалите транспортировочную ленту нового картриджа, установите его до щелчка и распечатайте тестовую страницу."),
    ("cartridge-order", "Заказ картриджей", "Как оформить заявку на новые картриджи.", ["картридж", "закупка"], "Для заказа картриджа укажите модель принтера, инвентарный номер, цвет и остаток в процентах. Замена выполняется после поставки."),
    ("print-quality", "Плохое качество печати", "Диагностика бледного текста, полос и пятен на странице.", ["печать", "качество"], "Если печать бледная или видны полосы, проверьте уровень тонера, выполните калибровку и распечатайте диагностическую страницу перед заменой картриджа."),
    ("printer-offline", "Принтер недоступен", "Что проверить, когда Windows показывает принтер offline.", ["принтер", "offline"], "Проверьте питание принтера, сетевой кабель, очередь печати и адрес принтера. Не создавайте дубликат очереди без проверки порта."),
    ("add-network-printer", "Добавление сетевого принтера", "Подключение пользователя к сетевому принтеру отдела.", ["принтер", "сеть"], "Откройте список принтеров, выберите добавление по имени сервера печати, найдите очередь отдела и установите драйвер из серверного каталога."),
    ("pc-cleaning", "Чистка компьютера от пыли", "Плановая чистка системного блока при шуме и перегреве.", ["чистка", "перегрев"], "Если компьютер шумит, перегревается или корпус покрыт пылью, оформите заявку на чистку. До визита техника не закрывайте вентиляционные отверстия."),
    ("account-unlock", "Разблокировка учетной записи", "Действия после нескольких ошибок ввода пароля.", ["учетная запись", "пароль"], "Если учетная запись заблокирована после неверного пароля, проверьте раскладку и Caps Lock, затем запросите разблокировку у службы поддержки."),
    ("password-policy", "Правила смены пароля", "Требования к корпоративному паролю.", ["пароль", "безопасность"], "Пароль должен быть уникальным, не передаваться коллегам и меняться при подозрении на компрометацию. Блокировка учетной записи описывается отдельной инструкцией."),
    ("backup-fileserver", "Проверка резервных копий файлового сервера", "Где смотреть расписание и результат backup файлового сервера.", ["backup", "файловый сервер"], "Откройте консоль резервного копирования, проверьте расписание файлового сервера, последний успешный backup и наличие ошибок восстановления."),
    ("trueconf-camera", "Камера не работает в TrueConf", "Проверка камеры, микрофона и разрешений перед видеосовещанием.", ["trueconf", "камера"], "Перед совещанием откройте настройки TrueConf, выберите камеру, проверьте разрешения операционной системы и закройте приложения, которые занимают устройство."),
    ("network-drive-access", "Доступ к сетевой папке отдела", "Настройка сетевого диска и разбор ошибок прав доступа.", ["сетевой диск", "права доступа"], "Подключите сетевую папку отдела через путь файлового сервера. Код 0x80070005 означает отказ в доступе и требует проверки членства пользователя в группе."),
    ("antivirus-update", "Антивирус не обновляет базы", "Проверка состояния антивирусной защиты и сервера обновлений.", ["антивирус", "обновление"], "Если антивирус не обновляет базы, проверьте службу защиты, доступ к серверу обновлений и дату последней успешной загрузки."),
    ("monitoring-alert", "Реакция на предупреждение мониторинга", "Порядок обработки alert мониторинга и эскалации.", ["мониторинг", "alert"], "При предупреждении мониторинга проверьте сервис, время последнего события и влияние на пользователей. При повторении эскалируйте ответственному администратору."),
    ("new-workplace", "Подготовка рабочего места нового сотрудника", "Чек-лист оборудования и доступов для нового сотрудника.", ["рабочее место", "новый сотрудник"], "Подготовьте компьютер, монитор, периферию, учетную запись, почту и доступы отдела до первого рабочего дня сотрудника."),
    ("outlook-profile", "Создание почтового профиля Outlook", "Настройка почтового профиля после переезда компьютера.", ["outlook", "почта"], "Создайте новый профиль Outlook, добавьте корпоративный почтовый ящик и дождитесь первичной синхронизации писем."),
    ("shared-mailbox", "Подключение общего почтового ящика", "Добавление shared mailbox сотруднику отдела.", ["почта", "общий ящик"], "Общий ящик подключается после выдачи разрешений. Проверьте членство пользователя в группе доступа и перезапустите Outlook."),
    ("outlook-cache", "Очистка кэша Outlook", "Когда пересоздавать локальный кэш почты.", ["outlook", "cache"], "Если письма отображаются неправильно, проверьте режим кэширования и пересоздайте локальный OST только после завершения синхронизации."),
    ("bitlocker-key", "Восстановление ключа BitLocker", "Как найти recovery key при блокировке диска.", ["bitlocker", "recovery"], "Не вводите ключ вслепую. Определите идентификатор ключа на экране и найдите соответствующий recovery key в системе хранения ключей."),
    ("dockingstation", "Док-станция не видит мониторы", "Диагностика docking station и периферии ноутбука.", ["док-станция", "монитор"], "Проверьте питание док-станции, кабель USB-C, обновление firmware и порядок подключения мониторов."),
    ("disk-space", "Очистка диска компьютера", "Что удалять при нехватке места на системном диске.", ["диск", "очистка"], "Проверьте размер профиля, временные файлы и корзину. Не удаляйте системные каталоги и файлы пользователей без согласования."),
    ("mfp-scan", "Сканирование на МФУ", "Настройка сканирования в папку пользователя.", ["мфу", "сканирование"], "Выберите адресную книгу МФУ, проверьте путь сетевой папки и выполните тестовое сканирование одной страницы."),
    ("rdp-access", "Подключение по RDP", "Запрос и диагностика удаленного рабочего стола.", ["rdp", "удаленный доступ"], "RDP доступ выдается только на согласованные компьютеры. Проверьте имя компьютера, членство в группе Remote Desktop Users и сетевую доступность."),
    ("slow-internet", "Медленный интернет на рабочем месте", "Первичная диагностика скорости и сетевого подключения.", ["интернет", "скорость"], "Проверьте кабель, индикатор порта, скорость сетевого адаптера и загрузку канала перед эскалацией сетевой команде."),
    ("ip-conflict", "Конфликт IP-адресов", "Действия при сообщении о дублировании IP.", ["ip", "конфликт"], "При конфликте IP-адресов не назначайте адрес вручную. Проверьте DHCP lease, коммутатор и устройство, которое уже занимает адрес."),
    ("dns-resolution", "Не резолвятся имена серверов", "Диагностика DNS на рабочей станции.", ["dns", "сеть"], "Если имена серверов не разрешаются, проверьте полученные DNS серверы, кэш клиента и доступность контроллера домена."),
    ("dhcp-lease", "Компьютер не получает адрес DHCP", "Проверка выдачи адреса и VLAN.", ["dhcp", "сеть"], "Если компьютер не получает адрес DHCP, проверьте патч-корд, порт коммутатора, VLAN и наличие lease в консоли DHCP."),
    ("software-install", "Установка разрешённого программного обеспечения", "Как запросить установку корпоративной программы.", ["software", "установка"], "Проверьте наличие программы в каталоге разрешённого ПО и оформите заявку с названием, версией и бизнес-обоснованием."),
    ("license-renewal", "Продление лицензии приложения", "Порядок продления лицензий корпоративных приложений.", ["лицензия", "продление"], "Перед продлением проверьте владельца лицензии, количество рабочих мест и дату окончания. Заявку согласуйте с финансовой службой."),
    ("equipment-move", "Перемещение оборудования", "Оформление переноса техники между кабинетами.", ["инвентарь", "перемещение"], "Перед перемещением оборудования ИНВ-88123 проверьте ответственного сотрудника, новый кабинет и отметку в инвентарной системе."),
    ("equipment-writeoff", "Списание оборудования", "Подготовка техники к списанию.", ["инвентарь", "списание"], "Перед списанием оборудования ИНВ-88124 проверьте сохранность данных, акт осмотра и решение комиссии."),
    ("reserve-equipment", "Резервное оборудование", "Правила хранения резервной техники.", ["инвентарь", "склад"], "Резервное устройство ИНВ-881234 хранится на складе и выдается только после оформления перемещения."),
    ("monitor-no-signal", "Монитор показывает нет сигнала", "Проверка кабеля, входа и видеовыхода компьютера.", ["монитор", "нет сигнала"], "Если монитор показывает нет сигнала, проверьте выбранный вход, кабель DisplayPort или HDMI и работу с другим компьютером."),
    ("keyboard-replace", "Замена клавиатуры", "Порядок выдачи исправной клавиатуры.", ["клавиатура", "периферия"], "Проверьте клавиатуру на другом компьютере. При неисправности оформите замену и укажите инвентарный номер рабочего места."),
    ("laptop-battery", "Быстро разряжается ноутбук", "Диагностика аккумулятора ноутбука.", ["ноутбук", "батарея"], "Проверьте износ аккумулятора, режим питания и температуру. Не оставляйте вздутую батарею в ноутбуке."),
    ("mobile-mail", "Корпоративная почта на телефоне", "Настройка почты на мобильном устройстве.", ["почта", "mobile"], "Установите одобренное почтовое приложение, добавьте корпоративную учетную запись и включите требования защиты устройства."),
    ("portal-access", "Доступ к корпоративному порталу", "Что проверить при ошибке входа на портал.", ["портал", "доступ"], "Проверьте доменную учетную запись, блокировку пароля и доступность портала из внутренней сети."),
    ("phishing-report", "Как сообщить о фишинговом письме", "Действия пользователя при подозрительном письме.", ["фишинг", "безопасность"], "Не открывайте вложения и не переходите по ссылкам. Перешлите письмо как вложение в адрес информационной безопасности и удалите его."),
]

CASES = [
    {"name": "vpn_setup_natural", "query": "как настроить vpn для удаленной работы", "expected": "vpn-setup", "group": "natural"},
    {"name": "vpn_client_morphology", "query": "не запускается впн клиент для удалённой работы", "expected": "vpn-setup", "group": "morphology"},
    {"name": "wifi_natural", "query": "не подключается корпоративный wifi в офисе", "expected": "wifi-office", "group": "natural"},
    {"name": "ambiguous_typo_connection", "query": "падключение", "expected": None, "acceptable_ids": ["wifi-office", "add-network-printer", "rdp-access", "vpn-setup", "shared-mailbox", "network-drive-access"], "group": "typo", "diagnostic": True, "ambiguity": "one-token typo of a generic connection noun; several connection articles are plausible"},
    {"name": "vacation_form", "query": "форма заявления на отпуск", "expected": "vacation-form", "group": "natural"},
    {"name": "cartridge_replace", "query": "как заменить пустой картридж в принтере", "expected": "cartridge-replacement", "group": "natural"},
    {"name": "ambiguous_typo_cartridge", "query": "картриджь", "expected": None, "acceptable_ids": ["cartridge-replacement", "cartridge-order", "print-quality"], "group": "typo", "diagnostic": True, "ambiguity": "one-token typo of generic cartridge; replacement, ordering, and print-quality articles are plausible"},
    {"name": "typo_trueconf_product", "query": "truecnf", "expected": "trueconf-camera", "group": "typo"},
    {"name": "typo_bitlocker_product", "query": "bitloker", "expected": "bitlocker-key", "group": "typo"},
    {"name": "typo_keyboard", "query": "клавиатурв", "expected": "keyboard-replace", "group": "typo"},
    {"name": "typo_antivirus", "query": "антивирусв", "expected": "antivirus-update", "group": "typo"},
    {"name": "typo_scanning", "query": "сканированние", "expected": "mfp-scan", "group": "typo"},
    {"name": "pc_noise_cleaning", "query": "компьютер шумит и перегревается от пыли", "expected": "pc-cleaning", "group": "natural"},
    {"name": "account_locked", "query": "учетная запись заблокирована после неверного пароля", "expected": "account-unlock", "group": "natural"},
    {"name": "backup_fileserver", "query": "где проверить резервные копии файлового сервера", "expected": "backup-fileserver", "group": "natural"},
    {"name": "trueconf_camera", "query": "камера не работает в trueconf перед совещанием", "expected": "trueconf-camera", "group": "natural"},
    {"name": "network_drive_rights", "query": "как настроить сетевую папку отдела и проверить права", "expected": "network-drive-access", "group": "natural"},
    {"name": "error_code_access", "query": "0x80070005", "expected": "network-drive-access", "group": "exact", "critical_exact": True},
    {"name": "inventory_hyphen", "query": "ИНВ-88123", "expected": "equipment-move", "group": "exact", "critical_exact": True},
    {"name": "inventory_numeric", "query": "88123", "expected": "equipment-move", "group": "exact", "critical_exact": True},
    {"name": "inventory_writeoff", "query": "ИНВ-88124", "expected": "equipment-writeoff", "group": "exact", "critical_exact": True},
    {"name": "antivirus_update", "query": "антивирус не обновляет базы", "expected": "antivirus-update", "group": "natural"},
    {"name": "monitoring_alert", "query": "что делать с предупреждением мониторинга", "expected": "monitoring-alert", "group": "natural"},
    {"name": "new_workplace", "query": "подготовить рабочее место нового сотрудника", "expected": "new-workplace", "group": "natural"},
    {"name": "outlook_profile", "query": "создать почтовый профиль outlook после переезда", "expected": "outlook-profile", "group": "natural"},
    {"name": "print_quality", "query": "бледная печать и полосы на странице", "expected": "print-quality", "group": "natural"},
    {"name": "shared_mailbox", "query": "подключить общий почтовый ящик сотруднику", "expected": "shared-mailbox", "group": "natural"},
    {"name": "vpn_certificate", "query": "истек сертификат vpn что делать", "expected": "vpn-certificate", "group": "natural"},
    {"name": "bitlocker_recovery", "query": "где найти recovery key bitlocker", "expected": "bitlocker-key", "group": "natural"},
    {"name": "docking_monitors", "query": "док станция не видит мониторы ноутбука", "expected": "dockingstation", "group": "natural"},
    {"name": "disk_space", "query": "на компьютере закончилось место на системном диске", "expected": "disk-space", "group": "natural"},
    {"name": "outlook_cache", "query": "когда очищать локальный кэш outlook", "expected": "outlook-cache", "group": "natural"},
    {"name": "mfp_scan", "query": "настроить сканирование на мфу в папку пользователя", "expected": "mfp-scan", "group": "natural"},
    {"name": "add_printer", "query": "добавить сетевой принтер отдела", "expected": "add-network-printer", "group": "natural"},
    {"name": "rdp_access", "query": "как запросить rdp доступ к рабочему компьютеру", "expected": "rdp-access", "group": "natural"},
    {"name": "slow_internet", "query": "медленно работает интернет на рабочем месте", "expected": "slow-internet", "group": "natural"},
    {"name": "ip_conflict", "query": "windows сообщает о конфликте ip адресов", "expected": "ip-conflict", "group": "natural"},
    {"name": "dns_resolution", "query": "не резолвятся имена серверов dns", "expected": "dns-resolution", "group": "natural"},
    {"name": "dhcp_lease", "query": "компьютер не получает адрес dhcp", "expected": "dhcp-lease", "group": "natural"},
    {"name": "software_install", "query": "как запросить установку разрешенного приложения", "expected": "software-install", "group": "natural"},
    {"name": "license_renewal", "query": "продлить лицензию корпоративного приложения", "expected": "license-renewal", "group": "natural"},
    {"name": "monitor_no_signal", "query": "монитор пишет нет сигнала", "expected": "monitor-no-signal", "group": "natural"},
    {"name": "keyboard_replace", "query": "заменить неисправную клавиатуру", "expected": "keyboard-replace", "group": "natural"},
    {"name": "laptop_battery", "query": "ноутбук быстро разряжается", "expected": "laptop-battery", "group": "natural"},
    {"name": "mobile_mail", "query": "настроить корпоративную почту на телефоне", "expected": "mobile-mail", "group": "natural"},
    {"name": "ranking_cartridge_order", "query": "заказ картриджей для принтера", "expected": "cartridge-order", "group": "ranking"},
    {"name": "ranking_guest_wifi", "query": "гостевой wifi для посетителей", "expected": "wifi-guest", "group": "ranking"},
    {"name": "ranking_vpn_certificate", "query": "сертификат vpn истек", "expected": "vpn-certificate", "group": "ranking"},
    {"name": "morphology_account_lock", "query": "разблокировать заблокированную учетную запись", "expected": "account-unlock", "group": "morphology"},
    {"name": "morphology_print_quality", "query": "бледным текстом и полосами печатает принтер", "expected": "print-quality", "group": "morphology"},
    {"name": "morphology_license", "query": "продление лицензий корпоративных приложений", "expected": "license-renewal", "group": "morphology"},
    {"name": "morphology_backup", "query": "резервная копия файлового сервера не создается", "expected": "backup-fileserver", "group": "morphology"},
    {"name": "morphology_mailbox", "query": "подключение общего почтового ящика сотруднику", "expected": "shared-mailbox", "group": "morphology"},
    {"name": "paraphrase_remote_desktop", "query": "как получить удаленный рабочий стол офисного компьютера", "expected": "rdp-access", "group": "paraphrase", "diagnostic": True},
    {"name": "paraphrase_vacation_blank", "query": "где взять бланк для отпуска", "expected": "vacation-form", "group": "paraphrase", "diagnostic": True},
    {"name": "paraphrase_slow_web", "query": "компьютер долго открывает сайты", "expected": "slow-internet", "group": "paraphrase", "diagnostic": True},
    {"name": "paraphrase_shared_address", "query": "общий адрес отдела в почте", "expected": "shared-mailbox", "group": "paraphrase", "diagnostic": True},
    {"name": "negative_unknown_inventory", "query": "ИНВ-89999", "expected": None, "group": "negative"},
    {"name": "negative_boundary_inventory", "query": "ИНВ-88123-01", "expected": None, "group": "negative"},
    {"name": "negative_unknown_error_code", "query": "0x80070006", "expected": None, "group": "negative"},
    {"name": "negative_gibberish", "query": "zxqwnoitak", "expected": None, "group": "negative"},
    {"name": "negative_offdomain", "query": "как испечь хлеб в домашней духовке", "expected": None, "group": "negative"},
    {"name": "negative_astronomy", "query": "телескоп для наблюдения за марсом", "expected": None, "group": "negative"},
    {"name": "negative_finance", "query": "личный кредит в банке без справок", "expected": None, "group": "negative"},
    {"name": "negative_random", "query": "qwfp zvbn lmno", "expected": None, "group": "negative"},
]


def _database_url() -> str:
    url = str(os.getenv("AI_RUN_TEST_DATABASE_URL") or "").strip()
    if not url.startswith(("postgresql://", "postgresql+")):
        raise RuntimeError("AI_RUN_TEST_DATABASE_URL must point to disposable local PostgreSQL")
    if urlparse(url).hostname not in {"127.0.0.1", "localhost"}:
        raise RuntimeError("refusing non-local PostgreSQL host")
    return url


def _test_database_name() -> str:
    name = f"a14qv3test{uuid.uuid4().hex[:10]}"
    if "test" not in name or not re.fullmatch(r"[a-z][a-z0-9_]*", name):
        raise RuntimeError("unsafe test database name")
    return name


def _psycopg_url(url: str) -> str:
    return url.replace("postgresql+psycopg://", "postgresql://", 1)


def _database_url_for_name(url: str, database_name: str) -> str:
    return sa.engine.make_url(url).set(database=database_name).render_as_string(hide_password=False)


def _create_test_database(admin_url: str, database_name: str) -> None:
    with psycopg.connect(_psycopg_url(admin_url), autocommit=True) as conn:
        conn.execute(f'CREATE DATABASE "{database_name}"')


def _drop_test_database(admin_url: str, database_name: str) -> None:
    with psycopg.connect(_psycopg_url(admin_url), autocommit=True) as conn:
        conn.execute(f'DROP DATABASE IF EXISTS "{database_name}" WITH (FORCE)')


def _schema_name() -> str:
    schema = f"a14rqv3test{uuid.uuid4().hex[:10]}"
    if "test" not in schema or not re.fullmatch(r"[a-z][a-z0-9_]*", schema):
        raise RuntimeError("unsafe schema")
    return schema


def _article(row_tuple):
    article_id, title, summary, tags, body = row_tuple
    return {
        "id": article_id,
        "title": title,
        "summary": summary,
        "status": "published",
        "updated_at": "2026-10-02T00:00:00Z",
        "content": {"overview": body},
        "attachments": [],
        "article_type": "runbook",
        "category": "support",
        "tags": tags,
        "visibility_scope": "global",
        "owner_user_id": 1,
        "created_by": "admin",
        "department_id": "",
    }


def _metadata(article):
    return json.dumps({
        "article_id": article["id"],
        "title": article["title"],
        "category": article["category"],
        "article_type": article["article_type"],
        "visibility_scope": "global",
        "owner_user_id": 1,
        "created_by": "admin",
        "department_id": "",
        "summary": article["summary"],
        "tags": article["tags"],
    }, ensure_ascii=False)


def _chunks(article):
    text = retrieval_module._article_to_text(article)
    return [
        AppAiKbChunk(
            id=f"rep-{article['id']}-{index}",
            document_id=f"doc-{article['id']}",
            kb_article_id=article["id"],
            chunk_index=index,
            title=article["title"],
            content=chunk,
            metadata_json=_metadata(article),
        )
        for index, chunk in enumerate(retrieval_module._chunk_text(text))
    ]


def _document(article):
    return AppAiKbDocument(
        id=f"doc-{article['id']}",
        kb_article_id=article["id"],
        title=article["title"],
        status="published",
        content_hash=retrieval_module._article_index_content_hash(article, None),
        payload_json="{}",
    )


def _measure(fn, user, *, postgres_fallback_calls=0, require_postgres_attribution=True):
    results = []
    latencies = []
    for case in CASES:
        case_latencies = []
        repeat_ids = []
        repeat_rows = []
        for _ in range(REPEATS):
            started = time.perf_counter()
            rows = fn(query=case["query"], limit=3, current_user=user)
            case_latencies.append((time.perf_counter() - started) * 1000.0)
            repeat_rows.append(rows)
            repeat_ids.append([str(item.get("article_id") or "") for item in rows])
        latencies.extend(case_latencies)
        ids = repeat_ids[0]
        rows = repeat_rows[0]
        stable_order = all(item == ids for item in repeat_ids)
        expected = case.get("expected")
        acceptable_ids = list(case.get("acceptable_ids") or [])
        hit1 = bool(expected and ids and ids[0] == expected)
        hit3 = bool(expected and expected in ids[:3])
        acceptable_hit1 = bool(acceptable_ids and ids and ids[0] in acceptable_ids)
        acceptable_hit3 = bool(acceptable_ids and any(item in acceptable_ids for item in ids[:3]))
        reference_hit1 = hit1 if expected else acceptable_hit1
        reference_hit3 = hit3 if expected else acceptable_hit3
        top_results = [
            {
                "article_id": str(item.get("article_id") or ""),
                "score": float(item.get("score") or 0.0),
                "score_unit": str(item.get("score_unit") or ""),
                "match_stage": str(item.get("match_stage") or ""),
            }
            for item in rows
        ]
        results.append({
            **case,
            "top_ids": ids,
            "top_results": top_results,
            "repeat_ids": repeat_ids,
            "stable_order": stable_order,
            "rank": ids.index(expected) + 1 if expected in ids else None,
            "hit1": hit1,
            "hit3": hit3,
            "acceptable_hit1": acceptable_hit1,
            "acceptable_hit3": acceptable_hit3,
            "reference_hit1": reference_hit1,
            "reference_hit3": reference_hit3,
            "false_positive": bool(expected is None and not acceptable_ids and ids),
            "python_stage_rows": sum(
                1
                for repeated in repeat_rows
                for item in repeated
                if str(item.get("match_stage") or "").startswith("python")
            ),
            "invalid_postgres_stage_rows": sum(
                1
                for repeated in repeat_rows
                for item in repeated
                if str(item.get("match_stage") or "") not in {"strict", "exact_identifiers", "bounded_or", "trgm"}
            ),
            "p50_ms": round(statistics.median(case_latencies), 3),
        })
    scored_results = [item for item in results if not item.get("diagnostic")]
    diagnostic_results = [item for item in results if item.get("diagnostic")]
    positive = [item for item in scored_results if item["expected"]]
    negative = [item for item in scored_results if item["expected"] is None]
    critical = [item for item in positive if item.get("critical_exact")]
    by_group = {}
    for group in sorted({item["group"] for item in positive}):
        rows = [item for item in positive if item["group"] == group]
        by_group[group] = {
            "cases": len(rows),
            "hit_at_1": round(sum(item["hit1"] for item in rows) / len(rows), 4),
            "hit_at_3": round(sum(item["hit3"] for item in rows) / len(rows), 4),
        }
    diagnostic_by_group = {}
    for group in sorted({item["group"] for item in diagnostic_results}):
        rows = [item for item in diagnostic_results if item["group"] == group]
        diagnostic_by_group[group] = {
            "cases": len(rows),
            "reference_hit_at_1": round(sum(item["reference_hit1"] for item in rows) / len(rows), 4),
            "reference_hit_at_3": round(sum(item["reference_hit3"] for item in rows) / len(rows), 4),
        }
    stage_counts = {}
    for item in results:
        for row in item["top_results"]:
            stage = row["match_stage"] or "missing"
            stage_counts[stage] = stage_counts.get(stage, 0) + 1
    resolved_postgres_fallback_calls = (
        int(postgres_fallback_calls()) if callable(postgres_fallback_calls) else int(postgres_fallback_calls)
    )
    metrics = {
        "positive_cases": len(positive),
        "negative_cases": len(negative),
        "diagnostic_cases": len(diagnostic_results),
        "critical_exact_cases": len(critical),
        "hit_at_1": round(sum(item["hit1"] for item in positive) / len(positive), 4),
        "hit_at_3": round(sum(item["hit3"] for item in positive) / len(positive), 4),
        "critical_exact_hit_at_1": round(sum(item["hit1"] for item in critical) / len(critical), 4) if critical else None,
        "negative_false_positives": sum(item["false_positive"] for item in negative),
        "unstable_order_cases": sum(1 for item in scored_results if not item["stable_order"]),
        "diagnostic_unstable_order_cases": sum(1 for item in diagnostic_results if not item["stable_order"]),
        "python_stage_rows": sum(item["python_stage_rows"] for item in results),
        "invalid_postgres_stage_rows": sum(item["invalid_postgres_stage_rows"] for item in results),
        "postgres_fallback_calls": resolved_postgres_fallback_calls,
        "first_repeat_stage_counts": stage_counts,
        "by_group": by_group,
        "diagnostic_by_group": diagnostic_by_group,
        "avg_latency_ms": round(statistics.fmean(latencies), 3),
        "p50_latency_ms": round(statistics.median(latencies), 3),
        "p95_latency_ms": round(sorted(latencies)[min(len(latencies)-1, int(len(latencies)*0.95))], 3),
    }
    metrics["acceptance_passed"] = (
        metrics["hit_at_1"] >= ACCEPTANCE["positive_hit_at_1_min"]
        and metrics["hit_at_3"] >= ACCEPTANCE["positive_hit_at_3_min"]
        and by_group.get("natural", {}).get("hit_at_1", 0.0) >= ACCEPTANCE["natural_hit_at_1_min"]
        and by_group.get("morphology", {}).get("hit_at_1", 0.0) >= ACCEPTANCE["morphology_hit_at_1_min"]
        and by_group.get("typo", {}).get("hit_at_1", 0.0) >= ACCEPTANCE["typo_hit_at_1_min"]
        and by_group.get("typo", {}).get("hit_at_3", 0.0) >= ACCEPTANCE["typo_hit_at_3_min"]
        and by_group.get("ranking", {}).get("hit_at_1", 0.0) >= ACCEPTANCE["ranking_hit_at_1_min"]
        and metrics["negative_false_positives"] <= ACCEPTANCE["negative_false_positive_max"]
        and metrics["critical_exact_hit_at_1"] >= ACCEPTANCE["critical_exact_hit_at_1_min"]
        and metrics["unstable_order_cases"] <= ACCEPTANCE["unstable_order_cases_max"]
        and (
            not require_postgres_attribution
            or (
                metrics["postgres_fallback_calls"] <= ACCEPTANCE["postgres_fallback_calls_max"]
                and metrics["python_stage_rows"] == 0
                and metrics["invalid_postgres_stage_rows"] == 0
            )
        )
    )
    return metrics, results


def main() -> int:
    run_started = datetime.now(timezone.utc)
    run_id = f"{run_started.strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:8]}"
    schema = _schema_name()
    admin_database_url = _database_url()
    test_database_name = _test_database_name()
    database_url = _database_url_for_name(admin_database_url, test_database_name)
    _create_test_database(admin_database_url, test_database_name)
    engine = sa.create_engine(database_url, pool_pre_ping=True).execution_options(
        schema_translate_map={"app": schema, "system": schema, "chat": schema}
    )
    schema_dropped = False
    database_dropped = False
    try:
        with engine.begin() as conn:
            conn.execute(sa.text(f'CREATE SCHEMA IF NOT EXISTS "{schema}"'))
            conn.execute(sa.text("CREATE EXTENSION IF NOT EXISTS pg_trgm"))
        AppBase.metadata.create_all(engine, tables=[AppAiKbDocument.__table__, AppAiKbChunk.__table__])
        with engine.begin() as conn:
            conn.execute(sa.text(f'ALTER TABLE "{schema}".ai_kb_chunks ADD COLUMN IF NOT EXISTS search_vector tsvector GENERATED ALWAYS AS (setweight(to_tsvector(\'russian\', title), \'A\') || setweight(to_tsvector(\'russian\', content), \'D\')) STORED'))
            conn.execute(sa.text(f'CREATE INDEX IF NOT EXISTS ix_rep_fts ON "{schema}".ai_kb_chunks USING GIN (search_vector)'))
            conn.execute(sa.text(f'CREATE INDEX IF NOT EXISTS ix_rep_trgm ON "{schema}".ai_kb_chunks USING GIN (lower(title || \' \' || content) gin_trgm_ops)'))
        articles = {article_id: _article(row) for row in ARTICLES for article_id in [row[0]]}
        chunks = [chunk for article in articles.values() for chunk in _chunks(article)]
        with Session(engine) as session:
            session.add_all(chunks)
            session.add_all([_document(article) for article in articles.values()])
            session.commit()
        with engine.begin() as conn:
            conn.execute(sa.text(f'ANALYZE "{schema}".ai_kb_chunks'))
            postgres_version = str(conn.execute(sa.text("select version()")).scalar_one())
            trgm_threshold = str(conn.execute(sa.text("show pg_trgm.word_similarity_threshold")).scalar_one())

        @contextmanager
        def session_ctx(*_args, **_kwargs):
            session = Session(engine, expire_on_commit=False)
            try:
                yield session
                session.commit()
            except Exception:
                session.rollback()
                raise
            finally:
                session.close()

        fallback = retrieval_module.AiKbRetrievalService()
        adapter = retrieval_interface_module.PostgresFtsAiKbRetrievalAdapter(fallback)
        user = {"id": 2, "username": "quality", "role": "viewer", "permissions": []}

        def _get_articles_by_ids(article_ids, current_user=None):
            if current_user is None:
                return {}
            return {article_id: articles[article_id] for article_id in article_ids if article_id in articles}

        with patch.dict(os.environ, {"AI_KB_PG_HYBRID_FTS_ENABLED": "1"}), \
            patch.object(retrieval_interface_module, "app_session", session_ctx), \
            patch.object(retrieval_module, "app_session", session_ctx), \
            patch.object(retrieval_interface_module.department_service, "get_user_department_ids", lambda *args, **kwargs: []), \
            patch.object(retrieval_module.kb_service, "get_articles_by_ids", _get_articles_by_ids), \
            patch.object(retrieval_module.kb_service, "resolve_effective_primary_attachment", lambda article: None), \
            patch.object(retrieval_module, "ensure_app_schema_initialized", lambda *a, **k: None):
            with patch.object(fallback, "retrieve", wraps=fallback.retrieve) as fallback_retrieve_spy:
                adapter.retrieve(query="как настроить vpn для удаленной работы", limit=3, current_user=user)
                pg_metrics, pg_results = _measure(
                    adapter.retrieve,
                    user,
                    postgres_fallback_calls=lambda: fallback_retrieve_spy.call_count,
                    require_postgres_attribution=True,
                )
            fallback.retrieve(query="как настроить vpn для удаленной работы", limit=3, current_user=user)
            py_metrics, py_results = _measure(fallback.retrieve, user, require_postgres_attribution=False)
    finally:
        try:
            with engine.begin() as conn:
                conn.execute(sa.text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
            schema_dropped = True
        finally:
            engine.dispose()
            _drop_test_database(admin_database_url, test_database_name)
            database_dropped = True

    try:
        git_head = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=ROOT,
            check=False,
            capture_output=True,
            text=True,
        ).stdout.strip()
    except Exception:
        git_head = ""
    git_status = ""
    try:
        git_status = subprocess.run(
            ["git", "status", "--short"],
            cwd=ROOT,
            check=False,
            capture_output=True,
            text=True,
        ).stdout
    except Exception:
        pass
    result = {
        "run_id": run_id,
        "executed_at_utc": run_started.isoformat(),
        "schema": schema,
        "schema_dropped": schema_dropped,
        "corpus_articles": len(articles),
        "corpus_chunks": len(chunks),
        "cases": len(CASES),
        "repeats_per_case": REPEATS,
        "acceptance": ACCEPTANCE,
        "provenance": {
            "script_sha256_at_startup": SCRIPT_SHA256_AT_STARTUP,
            "retrieval_module_sha256": RETRIEVAL_MODULE_SHA256,
            "retrieval_interface_sha256": RETRIEVAL_INTERFACE_SHA256,
            "git_head": git_head,
            "git_tree_dirty": bool(git_status.strip()),
            "python_version": platform.python_version(),
            "sqlalchemy_version": sa.__version__,
            "psycopg_version": getattr(psycopg, "__version__", "unknown"),
            "postgresql_version": postgres_version,
            "pg_trgm_word_similarity_threshold": trgm_threshold,
            "database_host": urlparse(database_url).hostname,
            "test_database_name": test_database_name,
            "test_database_dropped": database_dropped,
            "effective_feature_flags": {"AI_KB_PG_HYBRID_FTS_ENABLED": "1"},
            "service_state_isolation": "temporary sqlite APP_DATABASE_URL; department memberships patched empty",
            "python_fallback_comparison": "same indexed corpus; Python arm warmed once before measurement",
            "postgres_arm_fallback_handling": "fallback.retrieve spy counts every PostgreSQL-arm fallback invocation; row stages are additionally allowlisted",
        },
        "postgres_hybrid": {"metrics": pg_metrics, "cases": pg_results},
        "python_fallback": {"metrics": py_metrics, "cases": py_results},
        "limits": [
            "curated synthetic corpus, not production data",
            "same-agent curation rather than independent human annotation",
            "small mostly single-chunk articles; quality evidence only, not capacity evidence",
            "ambiguous one-token typo cases and semantic paraphrase cases are diagnostics outside acceptance",
            "manual fixture DDL is not Alembic migration evidence",
            "acceptance criteria declared in source before the first v3 execution",
        ],
    }
    out = Path(__file__).with_name(f"a14_representative_quality_probe_v3_result_{run_id}.json")
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "articles": len(articles),
        "chunks": len(chunks),
        "cases": len(CASES),
        "postgres_metrics": pg_metrics,
        "python_metrics": py_metrics,
        "failed_pg_cases": [
            {"name": item["name"], "query": item["query"], "expected": item.get("expected"), "top_ids": item["top_ids"]}
            for item in pg_results
            if (item.get("expected") and not item["hit1"]) or item["false_positive"] or not item["stable_order"]
        ],
        "result": str(out),
    }, ensure_ascii=False, indent=2))
    for cached_engine in list(getattr(appdb_db_module, "_engines", {}).values()):
        cached_engine.dispose()
    return 0 if pg_metrics["acceptance_passed"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
