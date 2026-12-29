#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Обработчик отправки актов приема-передачи на email
"""
import logging
import os
import asyncio
import re
from datetime import datetime
from pathlib import Path
from telegram import Update, InlineKeyboardButton, InlineKeyboardMarkup, ReplyKeyboardRemove
from telegram.ext import ContextTypes

from bot.utils.decorators import handle_errors, require_user_access
from bot.database_manager import database_manager

# Импортируем функцию безопасного удаления файлов
from bot.services.pdf_generator import remove_file_with_retry, remove_word_temp_files

logger = logging.getLogger(__name__)


_UNKNOWN = "Почтовый сервер не подтвердил отправку. Перед повтором проверьте отправленные письма HUB-IT."


def _send_act_files(*, recipient_email, files, subject, body) -> bool | None:
    """Use the web portal's sender. None means Exchange may have accepted the message."""
    from backend.services.task_email_service import EmailDeliveryOutcomeUnknownError, task_email_service

    try:
        attachments = []
        for path in files.values():
            source = Path(path)
            content = source.read_bytes()
            if not content:
                return False
            attachments.append((source.name, content))
        if not attachments:
            return False
        return task_email_service.send_outgoing_email(
            recipient_email=recipient_email, subject=subject, body_text=body,
            attachments=attachments, raise_on_error=True,
        )
    except EmailDeliveryOutcomeUnknownError:
        logger.warning("Подтверждение отправки актов не получено")
        return None
    except Exception as exc:
        logger.error("Ошибка отправки актов через HUB-IT (%s)", type(exc).__name__)
        return False


async def _finish_sent_files(paths):
    # A cleanup failure must not make an accepted message retryable.
    for path in paths:
        try:
            await asyncio.to_thread(remove_file_with_retry, path, max_attempts=3, delay=0.3)
            if str(path).lower().endswith(".docx"):
                await asyncio.to_thread(remove_word_temp_files, path)
        except Exception as exc:
            logger.warning("Не удалось убрать временный файл акта (%s)", type(exc).__name__)


async def _confirm_sent(message, text, **kwargs):
    try:
        await message.edit_text(text, **kwargs)
    except Exception as exc:
        logger.warning("Письмо отправлено, подтверждение Telegram недоступно (%s)", type(exc).__name__)


async def send_multiple_acts_email(recipient_email: str, acts_info: dict) -> bool | None:
    """Отправить все акты одним письмом через ящик HUB-IT."""
    try:
        acts_list = acts_info.get('acts', [])
        new_employee = acts_info.get('new_employee', 'Неизвестный')
        total_equipment = acts_info.get('total_equipment', 0)
        db_name = acts_info.get('db_name', '')
        
        # Формируем тему письма
        date_str = datetime.now().strftime("%d.%m.%Y")
        subject = f"Акты приема-передачи оборудования от {date_str}"
        
        # Формируем тело письма
        body_lines = [
            "Добрый день!",
            "",
            "Во вложении акты приема-передачи оборудования:",
            ""
        ]
        
        # Добавляем список актов
        for idx, act in enumerate(acts_list, 1):
            old_employee = act.get('old_employee', 'Неизвестный')
            equipment_count = act.get('equipment_count', 0)
            body_lines.append(
                f"{idx}. От {old_employee} → {new_employee} ({equipment_count} ед.)"
            )
        
        body_lines.extend([
            "",
            f"Всего единиц оборудования: {total_equipment}",
            f"База данных: {db_name}" if db_name else "",
            f"Дата: {datetime.now().strftime('%d.%m.%Y %H:%M')}",
            "",
            "Пожалуйста, подпишите акты и отправьте подписанные отсканированные акты ответным письмом.",
            "",
            "Спасибо!"
        ])
        
        body = "\n".join(line for line in body_lines if line is not None)
        files = {idx: act.get("pdf_path") for idx, act in enumerate(acts_list)}
        return await asyncio.to_thread(
            _send_act_files, recipient_email=recipient_email, files=files, subject=subject, body=body,
        )
    except Exception as exc:
        logger.error("Не удалось подготовить акты (%s)", type(exc).__name__)
        return False


@handle_errors
@require_user_access
async def handle_act_action_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """
    Обработка действий после создания акта: отправка на email или пропуск.
    Поддерживает как одиночные акты (act_file_info), так и множественные (act_files_info).
    """
    query = update.callback_query
    acts_info = context.user_data.get('act_files_info')
    if query.data != 'act:skip' and acts_info and acts_info.get("db_name"):
        if acts_info["db_name"] != database_manager.get_user_database(update.effective_user.id):
            await query.answer(text="Выберите исходный каталог перед отправкой актов.", show_alert=True)
            return
    await query.answer(text="Обрабатываю действие…", show_alert=False)
    logger.info(f"[ACT_EMAIL] Получен callback: {query.data}")
    logger.info(f"[ACT_EMAIL] User ID: {update.effective_user.id}")

    try:
        data = query.data
        
        # Fallback на старую структуру для обратной совместимости
        act_info = context.user_data.get('act_file_info')

        if data == 'act:skip':
            # Удаляем все временные файлы с механизмом повторных попыток
            if acts_info and acts_info.get('acts'):
                for act in acts_info['acts']:
                    pdf_path = act.get('pdf_path')  # Исправлено: было 'path'
                    if pdf_path and os.path.exists(pdf_path):
                        await asyncio.to_thread(remove_file_with_retry, pdf_path, max_attempts=3, delay=0.3)
                        # Также удаляем временные файлы Word если это DOCX
                        if pdf_path.endswith('.docx'):
                            remove_word_temp_files(pdf_path)
            elif act_info and act_info.get('path') and os.path.exists(act_info['path']):
                await asyncio.to_thread(remove_file_with_retry, act_info['path'], max_attempts=3, delay=0.3)
                if act_info['path'].endswith('.docx'):
                    remove_word_temp_files(act_info['path'])
            
            context.user_data.pop('act_files_info', None)
            context.user_data.pop('act_file_info', None)
            await query.edit_message_text("⏭ Действие пропущено. Возвращаю в главное меню…")
            from bot.handlers.start import return_to_main_menu
            await return_to_main_menu(update, context)
            return

        elif data == 'act:email_owners':
            logger.info("Отправка актов прежним владельцам")
            
            # Отправка каждому старому владельцу его акта
            if not acts_info or not acts_info.get('acts'):
                logger.error(f"[ACT_EMAIL] acts_info пустой или нет актов!")
                await query.edit_message_text(
                    "❌ Информация об актах не найдена. Попробуйте выполнить перемещение заново."
                )
                from bot.handlers.start import return_to_main_menu
                await return_to_main_menu(update, context)
                return
            
            logger.info(f"[ACT_EMAIL] Найдено актов: {len(acts_info['acts'])}")
            acts_list = acts_info['acts']
            
            # Проверяем наличие файлов
            missing_files = []
            for act in acts_list:
                if not act.get('pdf_path') or not os.path.exists(act['pdf_path']):
                    missing_files.append(act.get('old_employee', 'Неизвестный'))
            
            if missing_files:
                await query.edit_message_text(
                    f"❌ <b>Некоторые файлы актов не найдены</b>\n\n"
                    f"Отсутствуют акты для:\n" + 
                    "\n".join(f"  • {emp}" for emp in missing_files) +
                    "\n\n💡 <i>Рекомендация: Попробуйте выполнить перемещение заново.</i>",
                    parse_mode='HTML'
                )
                from bot.handlers.start import return_to_main_menu
                await return_to_main_menu(update, context)
                return
            
            # Отправляем каждому старому владельцу
            await query.edit_message_text("📧 Отправка актов старым владельцам...")
            
            user_id = update.effective_user.id
            user_db = database_manager.create_database_connection(user_id)
            
            if not user_db:
                await context.bot.send_message(
                    chat_id=query.message.chat_id,
                    text="❌ База данных не выбрана. Пожалуйста, выберите базу данных в меню управления."
                )
                from bot.handlers.start import return_to_main_menu
                await return_to_main_menu(update, context)
                return
            
            successful_sends = []
            failed_sends = []
            remaining = []
            uncertain = False
            for act in acts_list:
                old_employee = act.get('old_employee', 'Неизвестный')
                pdf_path = act['pdf_path']
                filename = act.get('filename') or os.path.basename(pdf_path)
                try:
                    owner_email = await asyncio.to_thread(user_db.get_owner_email, old_employee, strict=True)
                    if not owner_email:
                        failed_sends.append({'employee': old_employee, 'reason': 'Email не найден в БД'})
                        remaining.append(act)
                        continue
                    subject = f"Акт приема-передачи оборудования: {filename}"
                    body = (
                        f"Добрый день, {old_employee}!\n\n"
                        "Во вложении акт приема-передачи оборудования.\n\n"
                        "Пожалуйста, подпишите его и отправьте подписанный отсканированный акт ответным письмом.\n\n"
                        "Спасибо!"
                    )
                    
                    success = await asyncio.to_thread(
                        _send_act_files,
                        recipient_email=owner_email,
                        files={'act_pdf': pdf_path},
                        subject=subject,
                        body=body
                    )
                    if success:
                        successful_sends.append({'employee': old_employee, 'email': owner_email, 'path': pdf_path})
                        continue
                    uncertain |= success is None
                    reason = "Отправка не подтверждена" if success is None else "Ошибка отправки email"
                except Exception as exc:
                    logger.error("Акт не отправлен (%s)", type(exc).__name__)
                    reason = "Проверьте получателя и файл акта"
                failed_sends.append({'employee': old_employee, 'reason': reason})
                remaining.append(act)
            
            context.user_data.pop("waiting_for_email", None)
            await _finish_sent_files(item["path"] for item in successful_sends
                                     if not any(act["pdf_path"] == item["path"] for act in remaining))
            if successful_sends and not failed_sends:
                result_text = (
                    f"✅ <b>Все акты успешно отправлены!</b>\n\n"
                    f"📧 Отправлено актов: {len(successful_sends)}\n\n"
                    "Получатели:\n"
                )
                for send in successful_sends:
                    result_text += f"  • {send['employee']} → {send['email']}\n"
                
                context.user_data.pop('act_files_info', None)
                
                await context.bot.send_message(
                    chat_id=query.message.chat_id,
                    text=result_text,
                    parse_mode='HTML'
                )
                from bot.handlers.start import return_to_main_menu
                await return_to_main_menu(update, context)
                
            else:
                # A manual follow-up must never include a previous recipient's document.
                acts_info["acts"] = remaining
                acts_info["total_equipment"] = sum(act.get("equipment_count", 0) for act in remaining)
                context.user_data.pop("waiting_for_email", None)
                lines = [f"Отправлено актов: {len(successful_sends)} из {len(acts_list)}."]
                lines.extend(f"{item['employee']} — {item['reason']}" for item in failed_sends)
                if uncertain:
                    lines.append(_UNKNOWN)
                lines.append("При ручной отправке все оставшиеся акты получит один адресат.")
                keyboard = [
                    [InlineKeyboardButton("✉️ Ввести email вручную", callback_data="act:email")],
                    [InlineKeyboardButton("⏭ Пропустить", callback_data="act:skip")],
                ]
                await context.bot.send_message(
                    chat_id=query.message.chat_id, text="\n".join(lines),
                    reply_markup=InlineKeyboardMarkup(keyboard),
                )
            
            return
        
        elif data == 'act:email':
            # Обработка множественных актов - ввод email вручную
            if acts_info and acts_info.get('acts'):
                acts_list = acts_info['acts']
                acts_count = len(acts_list)
                total_equipment = acts_info.get('total_equipment', 0)
                new_employee = acts_info.get('new_employee', 'Неизвестный')
                
                # Проверяем наличие файлов
                missing_files = []
                for act in acts_list:
                    if not act.get('pdf_path') or not os.path.exists(act['pdf_path']):  # Исправлено: было 'path'
                        missing_files.append(act.get('old_employee', 'Неизвестный'))
                
                if missing_files:
                    await query.edit_message_text(
                        f"❌ <b>Некоторые файлы актов не найдены</b>\n\n"
                        f"Отсутствуют акты для:\n" + 
                        "\n".join(f"  • {emp}" for emp in missing_files) +
                        "\n\n💡 <i>Рекомендация: Попробуйте выполнить перемещение заново.</i>",
                        parse_mode='HTML'
                    )
                    from bot.handlers.start import return_to_main_menu
                    await return_to_main_menu(update, context)
                    return
                
                # Предлагаем ввести email вручную
                await query.edit_message_text(
                    f"📧 <b>Отправка актов на email</b>\n\n"
                    f"📄 Количество актов: {acts_count}\n"
                    f"📦 Всего единиц оборудования: {total_equipment}\n"
                    f"👤 Новый владелец: {new_employee}\n\n"
                    f"Введите email адрес получателя:",
                    parse_mode='HTML'
                )
                await context.bot.send_message(
                    chat_id=query.message.chat_id,
                    text="✉️ Введите email адрес:",
                    reply_markup=ReplyKeyboardRemove()
                )
                
                context.user_data['waiting_for_email'] = True
                return
            
            # Fallback на старую структуру (одиночный акт)
            elif act_info:
                if not act_info.get('path') or not os.path.exists(act_info['path']):
                    await query.edit_message_text("❌ Файл акта не найден. Попробуйте выполнить перемещение заново.")
                    from bot.handlers.start import return_to_main_menu
                    await return_to_main_menu(update, context)
                    return

                filename = act_info.get('filename') or os.path.basename(act_info['path'])
                keyboard = InlineKeyboardMarkup([
                    [InlineKeyboardButton("📧 Отправить на email владельца", callback_data='act:email_owner')],
                    [InlineKeyboardButton("⌨️ Ввести email вручную", callback_data='act:email_input')]
                ])
                await query.edit_message_text(
                    f"Выберите способ отправки акта: {filename}",
                    reply_markup=keyboard
                )
                return
            else:
                await query.edit_message_text("❌ Информация об актах не найдена.")
                from bot.handlers.start import return_to_main_menu
                await return_to_main_menu(update, context)
                return

        elif data == 'act:email_input':
            # Для множественных актов просто запрашиваем email
            if acts_info and acts_info.get('acts'):
                acts_count = len(acts_info['acts'])
                await query.edit_message_text(f"📧 Введите email адрес для отправки {acts_count} актов:")
                await context.bot.send_message(
                    chat_id=query.message.chat_id,
                    text="Введите email адрес:",
                    reply_markup=ReplyKeyboardRemove()
                )
                context.user_data['waiting_for_email'] = True
                return
            
            # Fallback на старую структуру
            if not act_info or not act_info.get('path') or not os.path.exists(act_info['path']):
                await query.edit_message_text("❌ Файл акта не найден. Попробуйте выполнить перемещение заново.")
                from bot.handlers.start import return_to_main_menu
                await return_to_main_menu(update, context)
                return

            filename = act_info.get('filename') or os.path.basename(act_info['path'])
            await query.edit_message_text(f"📧 Введите email адрес для отправки акта: {filename}")
            await context.bot.send_message(
                chat_id=query.message.chat_id,
                text="Введите email адрес:",
                reply_markup=ReplyKeyboardRemove()
            )

            context.user_data['waiting_for_email'] = True
            context.user_data['email_file_info'] = {
                'path': act_info['path'],
                'filename': filename,
                'data_type': act_info.get('data_type', 'act_pdf')
            }
            return

        elif data == 'act:email_owner':
            # Эта функция работает только для одиночных актов
            if not act_info or not act_info.get('path') or not os.path.exists(act_info['path']):
                await query.edit_message_text("❌ Файл акта не найден. Попробуйте выполнить перемещение заново.")
                from bot.handlers.start import return_to_main_menu
                await return_to_main_menu(update, context)
                return

            filename = act_info.get('filename') or os.path.basename(act_info['path'])
            employee_name = act_info.get('from_employee_value')

            if not employee_name:
                keyboard = InlineKeyboardMarkup([
                    [InlineKeyboardButton("⌨️ Ввести email вручную", callback_data='act:email_input')]
                ])
                await query.edit_message_text(
                    "❌ Не удалось определить сотрудника-выдавшего акт. Введите email вручную.",
                    reply_markup=keyboard
                )
                return

            try:
                user_id = update.effective_user.id
                user_db = database_manager.create_database_connection(user_id)
                if user_db is None:
                    await query.edit_message_text(
                        "❌ База данных не выбрана. Пожалуйста, выберите базу данных в меню управления."
                    )
                    from bot.handlers.start import return_to_main_menu
                    await return_to_main_menu(update, context)
                    return

                owner_email = await asyncio.to_thread(user_db.get_owner_email, employee_name, strict=True)

                if not owner_email:
                    keyboard = InlineKeyboardMarkup([
                        [InlineKeyboardButton("⌨️ Ввести email вручную", callback_data='act:email_input')]
                    ])
                    await query.edit_message_text(
                        f"❌ Email владельца для сотрудника \"{employee_name}\" не найден. Введите email вручную.",
                        reply_markup=keyboard
                    )
                    return

                loading_message = await query.edit_message_text("📧 Отправка акта на email владельца…")

                try:
                    data_type = act_info.get('data_type', 'act_pdf')
                    
                    subject = f"Акт приема-передачи оборудования: {filename}"
                    body = (
                        "Добрый день!\n\n"
                        "Во вложении акт приема-передачи оборудования.\n\n"
                        "Пожалуйста, подпишите его и отправьте подписанный отсканированный акт ответным письмом.\n\n"
                        "Спасибо!"
                    )
                    
                    success = await asyncio.to_thread(
                        _send_act_files,
                        recipient_email=owner_email,
                        files={data_type: act_info['path']},
                        subject=subject,
                        body=body
                    )
                    if success is None:
                        await loading_message.edit_text(_UNKNOWN)
                        return
                    if success:
                        context.user_data.pop('act_file_info', None)
                        context.user_data.pop('email_file_info', None)
                        context.user_data.pop('waiting_for_email', None)
                        await _finish_sent_files([act_info['path']])
                        await _confirm_sent(loading_message, f"✅ Акт {filename} успешно отправлен на {owner_email}!")
                        from bot.handlers.start import return_to_main_menu
                        await return_to_main_menu(update, context)
                        return
                    else:
                        keyboard = InlineKeyboardMarkup([
                            [InlineKeyboardButton("⌨️ Ввести email вручную", callback_data='act:email_input')]
                        ])
                        await loading_message.edit_text(
                            "❌ Ошибка при отправке на email владельца. Введите email вручную.",
                            reply_markup=keyboard
                        )
                        return
                except Exception as e:
                    logger.error(f"Ошибка при автоматической отправке акта на email владельца: {e}")
                    keyboard = InlineKeyboardMarkup([
                        [InlineKeyboardButton("⌨️ Ввести email вручную", callback_data='act:email_input')]
                    ])
                    await query.edit_message_text(
                        "❌ Произошла ошибка при отправке. Введите email вручную.",
                        reply_markup=keyboard
                    )
                    return
            except Exception as e:
                logger.error(f"Ошибка при определении email владельца: {e}")
                keyboard = InlineKeyboardMarkup([
                    [InlineKeyboardButton("⌨️ Ввести email вручную", callback_data='act:email_input')]
                ])
                await query.edit_message_text(
                    "❌ Не удалось получить email владельца. Введите email вручную.",
                    reply_markup=keyboard
                )
                return

        # Если дошли сюда, значит callback_data не распознан
        logger.warning(f"[ACT_EMAIL] Неизвестный callback_data: {data}")
        await query.edit_message_text("❌ Неизвестное действие. Попробуйте выполнить операцию заново.")
        from bot.handlers.start import return_to_main_menu
        await return_to_main_menu(update, context)
        
    except Exception as e:
        logger.error(f"Ошибка при обработке act-действия: {e}", exc_info=True)
        await query.edit_message_text("❌ Ошибка при обработке запроса. Попробуйте позже.")



@handle_errors
async def handle_email_input(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """
    Обработчик ввода email адреса для отправки акта (одиночного или множественных)
    """
    if not context.user_data.get('waiting_for_email'):
        return
    
    if not update.message or not update.message.text:
        await update.message.reply_text("Пожалуйста, введите корректный email адрес.")
        return
    
    email_text = update.message.text.strip()
    
    # Валидация email
    if not validate_email(email_text):
        await update.message.reply_text(
            "❌ Некорректный формат email адреса.\n"
            "Пожалуйста, введите корректный email (например: user@example.com)"
        )
        return
    
    # Проверяем наличие множественных актов
    acts_info = context.user_data.get('act_files_info')
    
    if acts_info and acts_info.get('acts'):
        if (acts_info.get("db_name")
                and acts_info["db_name"] != database_manager.get_user_database(update.effective_user.id)):
            await update.message.reply_text("Выберите исходный каталог перед отправкой актов.")
            return
        # Обработка множественных актов
        acts_count = len(acts_info['acts'])
        total_equipment = acts_info.get('total_equipment', 0)
        new_employee = acts_info.get('new_employee', 'Неизвестный')
        
        loading_message = await update.message.reply_text(
            f"📧 <b>Отправка актов на email...</b>\n\n"
            f"📄 Актов: {acts_count}\n"
            f"📦 Единиц оборудования: {total_equipment}\n"
            f"📮 Получатель: {email_text}\n\n"
            f"⏳ Пожалуйста, подождите...",
            parse_mode='HTML'
        )
        
        try:
            success = await send_multiple_acts_email(email_text, acts_info)
            if success is None:
                context.user_data.pop('waiting_for_email', None)
                await loading_message.edit_text(_UNKNOWN)
                return
            
            if success:
                context.user_data.pop('waiting_for_email', None)
                context.user_data.pop('act_files_info', None)
                await _finish_sent_files(act['pdf_path'] for act in acts_info['acts'])
                await _confirm_sent(
                    loading_message,
                    f"✅ <b>Акты успешно отправлены!</b>\n\n"
                    f"📄 Отправлено актов: {acts_count}\n"
                    f"📦 Единиц оборудования: {total_equipment}\n"
                    f"👤 Новый владелец: {new_employee}\n"
                    f"📮 Получатель: {email_text}\n\n"
                    f"Все акты отправлены одним письмом.",
                    parse_mode='HTML'
                )
                
                from bot.handlers.start import return_to_main_menu
                await return_to_main_menu(update, context)
            else:
                # Предлагаем повторить при ошибке
                keyboard = InlineKeyboardMarkup([
                    [InlineKeyboardButton("🔄 Повторить", callback_data="act:email_input")],
                    [InlineKeyboardButton("⏭ Пропустить", callback_data="act:skip")]
                ])
                await loading_message.edit_text(
                    "❌ <b>Ошибка при отправке письма</b>\n\n"
                    "Возможные причины:\n"
                    "• Неверный формат email адреса\n"
                    "• Проблемы с почтовым сервисом\n"
                    "• Слишком большой размер вложений\n\n"
                    "💡 <i>Проверьте email адрес и попробуйте еще раз.</i>",
                    reply_markup=keyboard,
                    parse_mode='HTML'
                )
        except Exception as e:
            logger.error("Сбой обработки письма HUB-IT (%s)", type(e).__name__)
            keyboard = InlineKeyboardMarkup([
                [InlineKeyboardButton("🔄 Повторить", callback_data="act:email_input")],
                [InlineKeyboardButton("⏭ Пропустить", callback_data="act:skip")]
            ])
            await loading_message.edit_text(
                "❌ <b>Произошла критическая ошибка при отправке</b>\n\n"
                "Возможные причины:\n"
                "• Технические неполадки почтового сервиса\n"
                "• Проблемы с сетевым подключением\n"
                "• Ошибка в данных актов\n\n"
                "💡 <i>Рекомендация: Попробуйте позже или обратитесь к администратору.</i>",
                reply_markup=keyboard,
                parse_mode='HTML'
            )
        return
    
    # Fallback на старую структуру (одиночный акт)
    email_file_info = context.user_data.get('email_file_info')
    
    if not email_file_info or not email_file_info.get('path') or not os.path.exists(email_file_info['path']):
        await update.message.reply_text("❌ Файл акта не найден. Попробуйте выполнить перемещение заново.")
        context.user_data.pop('waiting_for_email', None)
        context.user_data.pop('email_file_info', None)
        from bot.handlers.start import return_to_main_menu
        await return_to_main_menu(update, context)
        return
    
    loading_message = await update.message.reply_text(f"📧 Отправка акта на {email_text}…")
    
    try:
        filename = email_file_info.get('filename') or os.path.basename(email_file_info['path'])
        data_type = email_file_info.get('data_type', 'act_pdf')
        
        subject = f"Акт приема-передачи оборудования: {filename}"
        body = (
            "Добрый день!\n\n"
            "Во вложении акт приема-передачи оборудования.\n\n"
            "Пожалуйста, подпишите его и отправьте подписанный отсканированный акт ответным письмом.\n\n"
            "Спасибо!"
        )
        
        success = await asyncio.to_thread(
            _send_act_files,
            recipient_email=email_text,
            files={data_type: email_file_info['path']},
            subject=subject,
            body=body
        )
        
        if success is None:
            context.user_data.pop('waiting_for_email', None)
            await loading_message.edit_text(_UNKNOWN)
            return
        if success:
            context.user_data.pop('waiting_for_email', None)
            context.user_data.pop('email_file_info', None)
            context.user_data.pop('act_file_info', None)
            await _finish_sent_files([email_file_info['path']])
            await _confirm_sent(loading_message, f"✅ Акт {filename} успешно отправлен на {email_text}!")
            
            from bot.handlers.start import return_to_main_menu
            await return_to_main_menu(update, context)
        else:
            # Предлагаем повторить при ошибке
            keyboard = InlineKeyboardMarkup([
                [InlineKeyboardButton("🔄 Повторить", callback_data="act:email_input")],
                [InlineKeyboardButton("⏭ Пропустить", callback_data="act:skip")]
            ])
            await loading_message.edit_text(
                "❌ <b>Ошибка при отправке письма</b>\n\n"
                "Возможные причины:\n"
                "• Неверный формат email адреса\n"
                "• Проблемы с почтовым сервисом\n"
                "• Слишком большой размер вложения\n\n"
                "💡 <i>Проверьте email адрес и попробуйте еще раз.</i>",
                reply_markup=keyboard,
                parse_mode='HTML'
            )
    except Exception as e:
        logger.error("Сбой обработки письма HUB-IT (%s)", type(e).__name__)
        keyboard = InlineKeyboardMarkup([
            [InlineKeyboardButton("🔄 Повторить", callback_data="act:email_input")],
            [InlineKeyboardButton("⏭ Пропустить", callback_data="act:skip")]
        ])
        await loading_message.edit_text(
            "❌ <b>Произошла критическая ошибка при отправке</b>\n\n"
            "Возможные причины:\n"
            "• Технические неполадки почтового сервиса\n"
            "• Проблемы с сетевым подключением\n"
            "• Ошибка в данных акта\n\n"
            "💡 <i>Рекомендация: Попробуйте позже или обратитесь к администратору.</i>",
            reply_markup=keyboard,
            parse_mode='HTML'
        )


def validate_email(email: str) -> bool:
    """
    Валидация email адреса
    
    Параметры:
        email: Email адрес для проверки
        
    Возвращает:
        bool: True если email корректен, иначе False
    """
    pattern = r'^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$'
    return re.match(pattern, email) is not None
