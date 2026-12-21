/**
 * PowerZoid Claude — extension.js
 * Compatible con GNOME Shell 45-48 (Fedora 42-44)
 *
 * Lee el porcentaje de uso desde:
 *   ~/.local/share/powerzoid-claude/usage.json
 *
 * Formato esperado del JSON:
 *   {
 *     "percentage": 75,
 *     "used": 150,
 *     "limit": 200,
 *     "model": "Claude Sonnet 4.5",
 *     "plan": "Pro",
 *     "reset_at": "mañana 09:00",
 *     "updated_at": "14:30 08/06/2026",
 *     "api_credits_usd": 48.41,
 *     "usage_credits_balance_usd": 7.57,
 *     "openai_credits_usd": 12.30
 *   }
 */

import GLib    from 'gi://GLib';
import Gio     from 'gi://Gio';
import St      from 'gi://St';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';

import { Extension }    from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PanelMenu   from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu   from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Main        from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

// ── Configuración ──────────────────────────────────────────────────────────
const USAGE_FILE_PARTS  = ['.local', 'share', 'powerzoid-claude', 'usage.json'];
const REFRESH_SECONDS   = 30;   // intervalo de refresco por timer
// Si entre dos ticks del timer pasa más que esto en tiempo real, el equipo
// estuvo suspendido: se reinicia el conteo de "tiempo en servicio".
const SUSPEND_GAP_MS    = REFRESH_SECONDS * 4 * 1000;
const ICON_NEUTRAL      = '⬡';  // hexágono (logo Anthropic)
const ICON_LOW          = '🟢';
const ICON_MED          = '🟡';
const ICON_HIGH         = '🔴';

const DESKTOP_UPDATE_SCRIPT_PARTS = ['.local', 'bin', 'update-claude-desktop.sh'];
const OPENAI_BROWSER_PARTS        = ['.local', 'bin', 'powerzoid-claude-openai-browser'];

const VALID_ALIGNS   = ['left', 'center', 'right'];
const DEFAULT_FONT_SIZE = 12;
const MIN_FONT_SIZE     = 8;
const MAX_FONT_SIZE     = 20;

const CONFIG_DIR_PARTS  = ['.config', 'powerzoid-claude'];
const POSITION_FILE     = 'panel-position';
const FONT_SIZE_FILE    = 'font-size';

// ── Detección de datos desactualizados ──────────────────────────────────────
// Umbrales de antigüedad (minutos) antes de avisar que una fuente dejó de
// refrescarse. powerzoid-claude-poller corre cada 60s (uso y usage credits);
// powerzoid-claude-credits-poller corre cada 15 min (créditos de API), así
// que se le da más margen para tolerar corridas fallidas puntuales.
// La antigüedad se mide desde lo más reciente entre el último dato y el
// momento en que el equipo entró en servicio (carga de la extensión o
// regreso de suspensión): así, tras encender el equipo no se avisa por las
// horas que estuvo apagado, sino solo si los pollers no logran refrescar
// durante el umbral completo ya en servicio (≈ varios intentos fallidos).
const STALE_CHECKS = [
    {
        key: 'usage', isoField: 'updated_at_iso', presenceField: 'percentage',
        thresholdMin: 10, label: 'Uso de mensajes',
        hint: 'Revisa: systemctl --user status powerzoid-claude-poller.timer',
        expiredField: 'usage_session_expired', site: 'claude.ai',
        expiredHint: 'Inicia sesión en claude.ai en tu navegador (Vivaldi/Chrome/Firefox); el poller la toma solo.',
    },
    {
        key: 'usageCredits', isoField: 'usage_credits_balance_updated_at_iso', presenceField: 'usage_credits_balance_usd',
        thresholdMin: 20, label: 'Usage credits (💰)',
        hint: 'Revisa: systemctl --user status powerzoid-claude-poller.timer',
        expiredField: 'usage_session_expired', site: 'claude.ai',
        expiredHint: 'Inicia sesión en claude.ai en tu navegador (Vivaldi/Chrome/Firefox); el poller la toma solo.',
    },
    {
        key: 'apiCredits', isoField: 'api_credits_updated_at_iso', presenceField: 'api_credits_usd',
        thresholdMin: 45, label: 'Créditos de API (💳)',
        hint: 'La sesión pudo expirar — ejecuta: powerzoid-claude-credits-poller --login',
        expiredField: 'api_credits_session_expired', site: 'platform.claude.com',
    },
    {
        key: 'openaiCredits', isoField: 'openai_credits_updated_at_iso', presenceField: 'openai_credits_usd',
        thresholdMin: 45, label: 'Créditos de OpenAI (🔷)',
        hint: 'Abre el menú → 🔷 Mostrar navegador OpenAI y revisa si pide iniciar sesión (o: powerzoid-claude openai-credits <monto>)',
    },
];

// ── Helpers ────────────────────────────────────────────────────────────────
function usageFilePath() {
    return GLib.build_filenamev([GLib.get_home_dir(), ...USAGE_FILE_PARTS]);
}

function usageDirPath() {
    return GLib.build_filenamev([GLib.get_home_dir(), ...USAGE_FILE_PARTS.slice(0, -1)]);
}

function desktopUpdateScriptPath() {
    return GLib.build_filenamev([GLib.get_home_dir(), ...DESKTOP_UPDATE_SCRIPT_PARTS]);
}

function openaiBrowserPath() {
    return GLib.build_filenamev([GLib.get_home_dir(), ...OPENAI_BROWSER_PARTS]);
}

function configDirPath() {
    return GLib.build_filenamev([GLib.get_home_dir(), ...CONFIG_DIR_PARTS]);
}

function panelPositionPath() {
    return GLib.build_filenamev([configDirPath(), POSITION_FILE]);
}

function fontSizePath() {
    return GLib.build_filenamev([configDirPath(), FONT_SIZE_FILE]);
}

function pctToIcon(pct) {
    if (pct >= 90) return ICON_HIGH;
    if (pct >= 60) return ICON_MED;
    return ICON_LOW;
}

function buildProgressBar(pct, width = 20) {
    const filled = Math.round(Math.min(100, Math.max(0, pct)) / 100 * width);
    return '▓'.repeat(filled) + '░'.repeat(width - filled);
}

function formatUsd(amount) {
    const n = Number(amount);
    return n < 0 ? `-$${(-n).toFixed(2)}` : `$${n.toFixed(2)}`;
}

// Color según el saldo restante: verde por defecto, amarillo <= $20, rojo <= $10.
const MONEY_COLOR_OK   = '#a6e3a1';
const MONEY_COLOR_WARN = '#f9e2af';
const MONEY_COLOR_LOW  = '#f38ba8';

// Créditos de OpenAI: siempre en azul (no varían de color según el saldo),
// salvo cuando el dato está desactualizado, donde se usa MONEY_COLOR_LOW
// igual que las demás fuentes.
const OPENAI_COLOR = '#89b4fa';

function moneyColor(amount) {
    const n = Number(amount);
    if (n <= 10) return MONEY_COLOR_LOW;
    if (n <= 20) return MONEY_COLOR_WARN;
    return MONEY_COLOR_OK;
}

// ── Indicador ──────────────────────────────────────────────────────────────
const ClaudeIndicator = GObject.registerClass(
class ClaudeIndicator extends PanelMenu.Button {

    _init(extension, initialAlign = 'left', initialFontSize = DEFAULT_FONT_SIZE) {
        super._init(0.0, 'PowerZoid Claude');

        this._ext          = extension;
        this._currentAlign = initialAlign;
        this._fontSize     = initialFontSize;
        this._fontSizeItem = null;
        this._alignItems   = {};
        this._staleNotified = {};   // key → ya se avisó de esta racha de datos viejos
        this._staleActive   = {};   // key → actualmente desactualizado (para el ícono ⚠)
        this._serviceStartMs = Date.now();  // inicio del período en servicio actual
        this._lastTickMs     = Date.now();

        // ── Widget en la barra superior ──
        const box = new St.BoxLayout({ style_class: 'panel-status-menu-box' });

        this._creditsPanelLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'powerzoid-claude-credits-panel',
        });
        this._creditsPanelLabel.visible = false;

        this._iconLabel = new St.Label({
            text: ICON_NEUTRAL,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'powerzoid-claude-icon',
        });

        this._pctLabel = new St.Label({
            text: ' ─ ─',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'powerzoid-claude-pct',
        });

        // Luz y % del límite semanal, a la derecha del de 5 horas
        this._weeklyIconLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'powerzoid-claude-icon',
        });
        this._weeklyIconLabel.visible = false;

        this._weeklyPctLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'powerzoid-claude-pct',
        });
        this._weeklyPctLabel.visible = false;

        this._usageCreditsPanelLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'powerzoid-claude-overuse-panel',
        });
        this._usageCreditsPanelLabel.visible = false;

        this._openaiCreditsPanelLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'powerzoid-claude-openai-panel',
        });
        this._openaiCreditsPanelLabel.visible = false;

        box.add_child(this._creditsPanelLabel);
        box.add_child(this._iconLabel);
        box.add_child(this._pctLabel);
        box.add_child(this._weeklyIconLabel);
        box.add_child(this._weeklyPctLabel);
        box.add_child(this._usageCreditsPanelLabel);
        box.add_child(this._openaiCreditsPanelLabel);
        this.add_child(box);

        // ── Menú desplegable ──
        this._buildMenu();

        // ── Inicialización ──
        GLib.mkdir_with_parents(usageDirPath(), 0o755);
        this._refresh();
        this._setupFileMonitor();
        this._startTimer();

        // ── Actualización de Claude Desktop ──
        this._desktopUpdateInfo = null;
        this._desktopUpdateChecking = false;
    }

    // ── Construcción del menú ──────────────────────────────────────────────
    _buildMenu() {
        // Nombre del modelo
        this._menuModel = new PopupMenu.PopupMenuItem('  Claude', { reactive: false });
        this._menuModel.label.style_class = 'powerzoid-claude-menu-model';
        this.menu.addMenuItem(this._menuModel);

        // Barra de progreso (texto Unicode)
        this._menuBar = new PopupMenu.PopupMenuItem('', { reactive: false });
        this._menuBar.label.style_class = 'powerzoid-claude-menu-bar';
        this.menu.addMenuItem(this._menuBar);

        // Línea de mensajes usados / límite
        this._menuStats = new PopupMenu.PopupMenuItem('', { reactive: false });
        this.menu.addMenuItem(this._menuStats);

        // Fecha de reset y última actualización
        this._menuReset = new PopupMenu.PopupMenuItem('', { reactive: false });
        this.menu.addMenuItem(this._menuReset);

        // Créditos de API restantes (opcional, entrada manual)
        this._menuCredits = new PopupMenu.PopupMenuItem('', { reactive: false });
        this._menuCredits.visible = false;
        this.menu.addMenuItem(this._menuCredits);

        // Saldo de "usage credits" (claude.ai, cubre excedentes del plan)
        this._menuUsageCreditsBalance = new PopupMenu.PopupMenuItem('', { reactive: false });
        this._menuUsageCreditsBalance.visible = false;
        this.menu.addMenuItem(this._menuUsageCreditsBalance);

        // Créditos de la API de OpenAI (opcional)
        this._menuOpenaiCredits = new PopupMenu.PopupMenuItem('', { reactive: false });
        this._menuOpenaiCredits.visible = false;
        this.menu.addMenuItem(this._menuOpenaiCredits);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Botón: Actualizar
        const refreshItem = new PopupMenu.PopupMenuItem('↻  Actualizar ahora');
        refreshItem.connect('activate', () => this._refresh());
        this.menu.addMenuItem(refreshItem);

        // Botón: Abrir Claude.ai
        const openItem = new PopupMenu.PopupMenuItem('↗  Abrir Claude.ai');
        openItem.connect('activate', () => {
            try {
                Gio.AppInfo.launch_default_for_uri('https://claude.ai', null);
            } catch (e) { /* ignorar */ }
        });
        this.menu.addMenuItem(openItem);

        // Botón: mini navegador de OpenAI (instancia única: si ya corre como
        // servicio oculto, solo trae su ventana al frente)
        const openaiBrowserItem = new PopupMenu.PopupMenuItem('🔷  Mostrar navegador OpenAI');
        openaiBrowserItem.connect('activate', () => {
            try {
                Gio.Subprocess.new([openaiBrowserPath()], Gio.SubprocessFlags.NONE);
            } catch (e) {
                this._notify('Créditos de OpenAI',
                    'No se encontró powerzoid-claude-openai-browser — ejecuta install.sh de nuevo.');
            }
        });
        this.menu.addMenuItem(openaiBrowserItem);

        // Botón: Ayuda del CLI
        const helpItem = new PopupMenu.PopupMenuItem('?  Cómo actualizar el uso…');
        helpItem.connect('activate', () => {
            try {
                Gio.AppInfo.launch_default_for_uri(
                    'https://github.com/ChristianLeal1978/powerzoid-claude#uso', null
                );
            } catch (e) { /* ignorar */ }
        });
        this.menu.addMenuItem(helpItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // ── Submenú de alineación ─────────────────────────────────────────
        this._posSubMenu = new PopupMenu.PopupSubMenuMenuItem('Posición en barra');
        this.menu.addMenuItem(this._posSubMenu);

        [
            ['← Alinear a la izquierda', 'left'],
            ['↔ Alinear al centro',       'center'],
            ['→ Alinear a la derecha',    'right'],
        ].forEach(([label, align]) => {
            const item = new PopupMenu.PopupMenuItem(label);
            this._alignItems[align] = item;
            item.connect('activate', () => this._setAlignment(align));
            this._posSubMenu.menu.addMenuItem(item);
        });
        this._updateAlignMarks(this._currentAlign);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // ── Tamaño de letra ────────────────────────────────────────────
        this._fontSizeItem = new PopupMenu.PopupMenuItem(this._fontSizeLabel(), { reactive: false });
        this._fontSizeItem.label.set_style('color: #aaa; font-style: italic;');
        this.menu.addMenuItem(this._fontSizeItem);

        const increaseItem = new PopupMenu.PopupMenuItem('A+   Aumentar letra');
        increaseItem.connect('activate', () => this._changeFontSize(1));
        this.menu.addMenuItem(increaseItem);

        const decreaseItem = new PopupMenu.PopupMenuItem('A−   Reducir letra');
        decreaseItem.connect('activate', () => this._changeFontSize(-1));
        this.menu.addMenuItem(decreaseItem);

        const resetItem = new PopupMenu.PopupMenuItem('↺    Restablecer tamaño');
        resetItem.connect('activate', () => {
            this._fontSize = DEFAULT_FONT_SIZE;
            this._fontSizeItem?.label.set_text(this._fontSizeLabel());
            this._ext.saveFontSize(this._fontSize);
            this._refresh();
        });
        this.menu.addMenuItem(resetItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Botón: Actualización de Claude Desktop (chequeo manual)
        this._desktopUpdateItem = new PopupMenu.PopupMenuItem('↻  Revisar versión de Claude Desktop');
        this._desktopUpdateItem.connect('activate', () => this._onDesktopUpdateActivate());
        this.menu.addMenuItem(this._desktopUpdateItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const hideItem = new PopupMenu.PopupMenuItem('🙈  Ocultar esta sesión');
        hideItem.connect('activate', () => this._hideForSession());
        this.menu.addMenuItem(hideItem);
    }

    // Oculta el indicador solo en memoria (sin tocar la config en disco):
    // vuelve a aparecer normalmente en el próximo inicio de sesión.
    _hideForSession() {
        this.menu.close();
        this.hide();
    }

    // ── Monitoreo de archivo ───────────────────────────────────────────────
    _setupFileMonitor() {
        try {
            const dirFile = Gio.File.new_for_path(usageDirPath());
            this._fileMonitor = dirFile.monitor_directory(
                Gio.FileMonitorFlags.NONE, null
            );
            this._fileMonitor.connect('changed', (_mon, file, _other, event) => {
                if (file.get_basename() === 'usage.json' &&
                    (event === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                     event === Gio.FileMonitorEvent.CREATED)) {
                    this._refresh();
                }
            });
        } catch (e) {
            log(`[PowerZoid Claude] Monitor de archivo: ${e.message}`);
        }
    }

    // ── Timer de refresco ─────────────────────────────────────────────────
    _startTimer() {
        this._timerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            REFRESH_SECONDS,
            () => {
                const now = Date.now();
                if (now - this._lastTickMs > SUSPEND_GAP_MS) {
                    log('[PowerZoid Claude] Regreso de suspensión detectado; se reinicia el período de gracia');
                    this._serviceStartMs = now;
                }
                this._lastTickMs = now;
                this._refresh();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    // ── Alineación ─────────────────────────────────────────────────────────
    _setAlignment(align) {
        if (align === this._currentAlign) return;
        this._ext.savePanelPosition(align);

        // Se difiere con idle_add para dejar terminar el cierre del menú y el
        // manejo del clic actual antes de destruir este mismo actor.
        const ext = this._ext;
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            ext.reposition(align);
            return GLib.SOURCE_REMOVE;
        });
    }

    _updateAlignMarks(activeAlign) {
        Object.entries(this._alignItems).forEach(([align, item]) => {
            item.setOrnament(
                align === activeAlign ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE
            );
        });
    }

    // ── Tamaño de letra ───────────────────────────────────────────────────
    _fontSizeLabel() {
        return `Tamaño: ${this._fontSize} px`;
    }

    _changeFontSize(delta) {
        this._fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, this._fontSize + delta));
        this._fontSizeItem?.label.set_text(this._fontSizeLabel());
        this._ext.saveFontSize(this._fontSize);
        this._refresh();
    }

    _iconStyle() {
        return `font-size: ${this._fontSize + 1}px;`;
    }

    _pctStyle(stale = false) {
        const color = stale ? ` color: ${MONEY_COLOR_LOW};` : '';
        return `font-size: ${this._fontSize}px;${color}`;
    }

    _creditsPanelStyle(color) {
        return `font-size: ${this._fontSize}px; color: ${color};`;
    }

    _overusePanelStyle(color) {
        return `font-size: ${this._fontSize}px; color: ${color};`;
    }

    _openaiPanelStyle(color) {
        return `font-size: ${this._fontSize}px; color: ${color};`;
    }

    // ── Tiempo hasta el reset ────────────────────────────────────────────
    // full = true: siempre "Xd Yh Zm" (para el reset semanal)
    _timeUntil(isoString, full = false) {
        if (!isoString) return '';
        try {
            const resetMs = new Date(isoString).getTime();
            const nowMs   = Date.now();
            const diffMs  = resetMs - nowMs;
            if (diffMs <= 0) return '↺';
            const totalMin = Math.floor(diffMs / 60000);
            const days     = Math.floor(totalMin / 1440);
            const hours    = Math.floor((totalMin % 1440) / 60);
            const mins     = totalMin % 60;
            if (full)      return `${days}d ${hours}h ${mins}m`;
            if (days > 0)  return `${days}d ${hours}h`;
            if (hours > 0) return `${hours}:${String(mins).padStart(2, '0')}`;
            return `${mins}m`;
        } catch (_) {
            return '';
        }
    }

    // ── Datos desactualizados ──────────────────────────────────────────────
    _formatAge(isoString) {
        if (!isoString) return '';
        const ts = Date.parse(isoString);
        if (Number.isNaN(ts)) return '';
        const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
        if (diffMin < 60) return `${diffMin} min`;
        const h = Math.floor(diffMin / 60);
        const m = diffMin % 60;
        return `${h}h ${m}m`;
    }

    // Compara cada timestamp *_iso contra su umbral y avisa por notificación
    // de escritorio la primera vez que una fuente cruza el umbral (no en
    // cada refresco mientras siga desactualizada). Devuelve qué claves están
    // desactualizadas ahora mismo, para marcarlas visualmente en el panel.
    _checkStaleness(d) {
        const stale = {};
        for (const check of STALE_CHECKS) {
            const present  = d[check.presenceField] !== undefined && d[check.presenceField] !== null;
            const iso      = d[check.isoField];
            const expired  = !!check.expiredField && d[check.expiredField] === true;
            let   isStale  = expired;

            if (!expired && present && iso) {
                const ts = Date.parse(iso);
                if (!Number.isNaN(ts)) {
                    const ageMin = (Date.now() - Math.max(ts, this._serviceStartMs)) / 60000;
                    isStale = ageMin > check.thresholdMin;
                }
            }

            stale[check.key] = isStale;
            this._staleActive[check.key] = isStale;

            if (isStale && !this._staleNotified[check.key]) {
                this._staleNotified[check.key] = true;
                log(`[PowerZoid Claude] Aviso de datos desactualizados: ${check.key} (hace ${this._formatAge(iso)})`);
                this._notify(
                    expired ? 'Sesión expirada' : 'Datos desactualizados',
                    expired
                        ? `${check.label}: la sesión de ${check.site} expiró.\n${check.expiredHint || check.hint}`
                        : `${check.label} lleva más de ${check.thresholdMin} min sin refrescarse ` +
                          `(hace ${this._formatAge(iso)}).\n${check.hint}`,
                    'dialog-warning-symbolic'
                );
            } else if (!isStale) {
                this._staleNotified[check.key] = false;
            }
        }
        return stale;
    }

    // ── Lectura y renderizado ─────────────────────────────────────────────
    _refresh() {
        try {
            const file = Gio.File.new_for_path(usageFilePath());

            if (!file.query_exists(null)) {
                this._renderEmpty('Sin datos · ejecuta: powerzoid-claude set <n>');
                return;
            }

            const [ok, raw] = file.load_contents(null);
            if (!ok) { this._renderEmpty('Error al leer el archivo'); return; }

            const data = JSON.parse(new TextDecoder().decode(raw));
            this._renderData(data);

        } catch (e) {
            log(`[PowerZoid Claude] Error al refrescar: ${e.message}`);
            this._renderEmpty(`Error: ${e.message}`);
        }
    }

    _renderData(d) {
        const pct    = Math.min(100, Math.max(0, Number(d.percentage) || 0));
        const used   = d.used   !== undefined ? d.used   : '?';
        const limit  = d.limit  !== undefined ? d.limit  : '?';
        const model  = d.model  ?? 'Claude';
        const plan   = d.plan   ? ` · ${d.plan}` : '';
        const resetAt = d.reset_at  ?? 'N/D';
        const updAt   = d.updated_at ?? '';

        const stale = this._checkStaleness(d);

        // ── Barra superior ──
        const timeLeft = this._timeUntil(d.reset_at_iso || '');
        this._iconLabel.set_text(pctToIcon(pct));
        this._iconLabel.set_style(this._iconStyle());
        const weeklyRaw = d.weekly_percentage;
        const hasWeekly = weeklyRaw !== undefined && weeklyRaw !== null;
        const weekly    = hasWeekly ? Math.min(100, Math.max(0, Number(weeklyRaw) || 0)) : 0;
        // Cada % va con su luz y su propio tiempo restante:
        // "🟢 3% · 3:28  🔴 93% · 0d 0h 58m"
        const staleMark = stale.usage ? ' ⚠' : '';
        this._pctLabel.set_text(
            ` ${pct}%` + (timeLeft ? ` · ${timeLeft}` : '') + (hasWeekly ? '  ' : staleMark)
        );
        this._pctLabel.set_style(this._pctStyle(stale.usage));

        this._weeklyIconLabel.visible = hasWeekly;
        this._weeklyPctLabel.visible  = hasWeekly;
        if (hasWeekly) {
            const weeklyLeft = this._timeUntil(d.weekly_reset_at_iso || '', true);
            this._weeklyIconLabel.set_text(pctToIcon(weekly));
            this._weeklyIconLabel.set_style(this._iconStyle());
            this._weeklyPctLabel.set_text(
                ` ${Math.round(weekly)}%` + (weeklyLeft ? ` · ${weeklyLeft}` : '') + staleMark
            );
            this._weeklyPctLabel.set_style(this._pctStyle(stale.usage));
        }

        const panelCredits = d.api_credits_usd;
        if (panelCredits !== undefined && panelCredits !== null) {
            const warn = stale.apiCredits ? ' ⚠' : '';
            this._creditsPanelLabel.set_text(`💳 $${Number(panelCredits).toFixed(2)}${warn} `);
            this._creditsPanelLabel.set_style(this._creditsPanelStyle(stale.apiCredits ? MONEY_COLOR_LOW : moneyColor(panelCredits)));
            this._creditsPanelLabel.visible = true;
        } else {
            this._creditsPanelLabel.visible = false;
        }

        const panelBalance = d.usage_credits_balance_usd;
        if (panelBalance !== undefined && panelBalance !== null) {
            const warn = stale.usageCredits ? ' ⚠' : '';
            this._usageCreditsPanelLabel.set_text(` 💰 ${formatUsd(panelBalance)}${warn}`);
            this._usageCreditsPanelLabel.set_style(this._overusePanelStyle(stale.usageCredits ? MONEY_COLOR_LOW : moneyColor(panelBalance)));
            this._usageCreditsPanelLabel.visible = true;
        } else {
            this._usageCreditsPanelLabel.visible = false;
        }

        const panelOpenai = d.openai_credits_usd;
        if (panelOpenai !== undefined && panelOpenai !== null) {
            const warn = stale.openaiCredits ? ' ⚠' : '';
            this._openaiCreditsPanelLabel.set_text(` 🔷 ${formatUsd(panelOpenai)}${warn}`);
            this._openaiCreditsPanelLabel.set_style(this._openaiPanelStyle(stale.openaiCredits ? MONEY_COLOR_LOW : OPENAI_COLOR));
            this._openaiCreditsPanelLabel.visible = true;
        } else {
            this._openaiCreditsPanelLabel.visible = false;
        }

        // ── Menú ──
        this._menuModel.label.set_text(`  ${model}${plan}`);

        const bar = buildProgressBar(pct);
        this._menuBar.label.set_text(`  ${bar}  ${pct}%`);

        let statsLine = `  Mensajes: ${used} / ${limit}`;
        if (hasWeekly) {
            statsLine = `  Semanal: ${buildProgressBar(weekly)}  ${weekly}%`;
            if (d.weekly_reset_at) statsLine += `\n  Reset semanal: ${d.weekly_reset_at}`;
        }
        this._menuStats.label.set_text(statsLine);

        let resetLine = `  Reset: ${resetAt}`;
        if (updAt) resetLine += `   ·   ${updAt}`;
        if (d.usage_session_expired === true)
            resetLine += `\n  ⚠ Sesión de claude.ai expirada — inicia sesión en tu navegador`;
        else if (stale.usage)
            resetLine += `\n  ⚠ Sin actualizar hace ${this._formatAge(d.updated_at_iso)}`;
        this._menuReset.label.set_text(resetLine);

        // ── Créditos de API (opcional) ──
        const credits = d.api_credits_usd;
        if (credits !== undefined && credits !== null) {
            const total = d.api_credits_total_usd;
            let text  = total
                ? `  💳 Créditos API: $${Number(credits).toFixed(2)} / $${Number(total).toFixed(2)}`
                : `  💳 Créditos API: $${Number(credits).toFixed(2)}`;
            if (stale.apiCredits) text += `  ⚠ sin actualizar hace ${this._formatAge(d.api_credits_updated_at_iso)}`;
            this._menuCredits.label.set_text(text);
            this._menuCredits.label.set_style(`color: ${stale.apiCredits ? MONEY_COLOR_LOW : moneyColor(credits)};`);
            this._menuCredits.visible = true;
        } else {
            this._menuCredits.visible = false;
        }

        // ── Saldo de usage credits (claude.ai) ──
        const balance = d.usage_credits_balance_usd;
        if (balance !== undefined && balance !== null) {
            let text = `  💰 Usage credits: ${formatUsd(balance)}`;
            if (stale.usageCredits) text += `  ⚠ sin actualizar hace ${this._formatAge(d.usage_credits_balance_updated_at_iso)}`;
            this._menuUsageCreditsBalance.label.set_text(text);
            this._menuUsageCreditsBalance.label.set_style(`color: ${stale.usageCredits ? MONEY_COLOR_LOW : moneyColor(balance)};`);
            this._menuUsageCreditsBalance.visible = true;
        } else {
            this._menuUsageCreditsBalance.visible = false;
        }

        // ── Créditos de la API de OpenAI (opcional) ──
        const openaiCredits = d.openai_credits_usd;
        if (openaiCredits !== undefined && openaiCredits !== null) {
            let text = `  🔷 Créditos OpenAI: ${formatUsd(openaiCredits)}`;
            if (stale.openaiCredits) text += `  ⚠ sin actualizar hace ${this._formatAge(d.openai_credits_updated_at_iso)}`;
            this._menuOpenaiCredits.label.set_text(text);
            this._menuOpenaiCredits.label.set_style(`color: ${stale.openaiCredits ? MONEY_COLOR_LOW : OPENAI_COLOR};`);
            this._menuOpenaiCredits.visible = true;
        } else {
            this._menuOpenaiCredits.visible = false;
        }
    }

    _renderEmpty(msg = 'Sin datos') {
        // Sin archivo de datos no hay nada que esté "desactualizado" —
        // resetea silenciosamente para no arrastrar avisos previos.
        for (const check of STALE_CHECKS) {
            this._staleActive[check.key]   = false;
            this._staleNotified[check.key] = false;
        }

        this._iconLabel.set_text(ICON_NEUTRAL);
        this._iconLabel.set_style(this._iconStyle());
        this._pctLabel.set_text(' ─ ─');
        this._weeklyIconLabel.visible = false;
        this._weeklyPctLabel.visible  = false;
        this._pctLabel.set_style(this._pctStyle());
        this._menuModel.label.set_text('  PowerZoid Claude');
        this._menuBar.label.set_text(`  ${msg}`);
        this._menuStats.label.set_text('');
        this._menuReset.label.set_text('  Comando: powerzoid-claude set 75');
        this._menuCredits.visible = false;
        this._creditsPanelLabel.visible = false;
        this._menuUsageCreditsBalance.visible = false;
        this._usageCreditsPanelLabel.visible = false;
        this._menuOpenaiCredits.visible = false;
        this._openaiCreditsPanelLabel.visible = false;
    }

    // ── Actualización de Claude Desktop (chequeo manual) ──────────────────
    _onDesktopUpdateActivate() {
        if (this._desktopUpdateChecking) return;

        // Si ya sabemos que hay actualización disponible, este clic la dispara.
        if (this._desktopUpdateInfo?.update_available) {
            this._launchDesktopUpdateTerminal();
            return;
        }

        // Si no, este clic dispara (o reintenta) el chequeo de versión.
        this._checkDesktopUpdate();
    }

    _checkDesktopUpdate() {
        if (this._desktopUpdateChecking) return;

        const scriptPath = desktopUpdateScriptPath();
        if (!GLib.file_test(scriptPath, GLib.FileTest.IS_EXECUTABLE)) {
            this._renderDesktopUpdateError();
            return;
        }

        this._desktopUpdateChecking = true;
        this._desktopUpdateItem.label.set_text('↻  Revisando Claude Desktop…');
        this._desktopUpdateItem.setSensitive(false);

        let proc;
        try {
            proc = Gio.Subprocess.new(
                [scriptPath, '--check', '--json'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
        } catch (e) {
            log(`[PowerZoid Claude] No se pudo iniciar la verificación de Claude Desktop: ${e.message}`);
            this._desktopUpdateChecking = false;
            this._renderDesktopUpdateError();
            return;
        }

        proc.communicate_utf8_async(null, null, (source, res) => {
            this._desktopUpdateChecking = false;
            try {
                const [, stdout] = source.communicate_utf8_finish(res);
                const data = JSON.parse(stdout.trim());
                if (data.error) throw new Error(data.error);
                this._desktopUpdateInfo = data;
                this._renderDesktopUpdate(data);
            } catch (e) {
                log(`[PowerZoid Claude] Error al verificar Claude Desktop: ${e.message}`);
                this._renderDesktopUpdateError();
            }
        });
    }

    _renderDesktopUpdate(data) {
        if (data.update_available) {
            const verb = data.installed === 'no-instalado' ? 'Instalar' : 'Actualizar a';
            this._desktopUpdateItem.label.set_text(`⬇  ${verb} Claude Desktop v${data.latest}`);
        } else {
            this._desktopUpdateItem.label.set_text(`✓  Claude Desktop al día (v${data.installed})`);
        }
        this._desktopUpdateItem.setSensitive(true);
    }

    _renderDesktopUpdateError() {
        this._desktopUpdateInfo = null;
        this._desktopUpdateItem.label.set_text('⚠  No se pudo verificar Claude Desktop (reintentar)');
        this._desktopUpdateItem.setSensitive(true);
    }

    _launchDesktopUpdateTerminal() {
        const scriptPath = desktopUpdateScriptPath();
        const innerCmd = `${GLib.shell_quote(scriptPath)} --yes; echo; ` +
            `read -p "Presiona Enter para cerrar..."`;

        const bin = GLib.find_program_in_path('gnome-terminal') ??
            GLib.find_program_in_path('kgx') ??
            GLib.find_program_in_path('ptyxis');

        if (!bin) {
            this._notifyDesktopUpdateError(
                'No se encontró un emulador de terminal (gnome-terminal, kgx o ptyxis).'
            );
            return;
        }

        try {
            Gio.Subprocess.new([bin, '--', 'bash', '-c', innerCmd], Gio.SubprocessFlags.NONE);
        } catch (e) {
            log(`[PowerZoid Claude] No se pudo abrir terminal para actualizar: ${e.message}`);
            this._notifyDesktopUpdateError('No se pudo abrir el emulador de terminal.');
        }
    }

    _notifyDesktopUpdateError(msg) {
        this._notify('Claude Desktop', msg);
    }

    // ── Notificaciones de escritorio (genérico) ────────────────────────────
    _notify(title, msg, iconName = 'dialog-error-symbolic') {
        if (!this._notifSource) {
            this._notifSource = new MessageTray.Source({
                title: 'PowerZoid Claude',
                iconName: 'dialog-error-symbolic',
            });
            Main.messageTray.add(this._notifSource);
        }

        const notification = new MessageTray.Notification({
            source: this._notifSource,
            title,
            body: msg,
            iconName,
        });
        this._notifSource.addNotification(notification);
    }

    // ── Limpieza ──────────────────────────────────────────────────────────
    destroy() {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = null;
        }
        if (this._fileMonitor) {
            this._fileMonitor.cancel();
            this._fileMonitor = null;
        }
        super.destroy();
    }
});

// ── Clase principal de la extensión ───────────────────────────────────────
export default class PowerZoidClaudeExtension extends Extension {
    enable() {
        const align    = this._loadPanelPosition();
        const fontSize = this._loadFontSize();
        this._indicator = new ClaudeIndicator(this, align, fontSize);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, align);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }

    // Recrea el indicador en la caja del panel indicada, sin pasar por
    // disableExtension/enableExtension: esas funciones tocan el gsetting
    // persistente "enabled-extensions" y compiten con el propio manejador
    // de GNOME Shell para ese cambio, dejando la extensión en estado
    // INACTIVE (el ícono desaparece) en vez de simplemente reubicarse.
    reposition(align) {
        const fontSize = this._indicator?._fontSize ?? this._loadFontSize();
        this._indicator?.destroy();
        this._indicator = new ClaudeIndicator(this, align, fontSize);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, align);
    }

    // ── Alineación ──────────────────────────────────────────────────────
    _loadPanelPosition() {
        try {
            const file = Gio.File.new_for_path(panelPositionPath());
            const [, bytes] = file.load_contents(null);
            const val = new TextDecoder().decode(bytes).trim();
            return VALID_ALIGNS.includes(val) ? val : 'left';
        } catch (_e) {}
        return 'left';
    }

    savePanelPosition(align) {
        try {
            Gio.File.new_for_path(configDirPath()).make_directory_with_parents(null);
        } catch (_e) {}
        try {
            const file = Gio.File.new_for_path(panelPositionPath());
            file.replace_contents(
                new TextEncoder().encode(align),
                null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        } catch (_e) {}
    }

    // ── Tamaño de letra ────────────────────────────────────────────────
    _loadFontSize() {
        try {
            const file = Gio.File.new_for_path(fontSizePath());
            const [, bytes] = file.load_contents(null);
            const val = parseInt(new TextDecoder().decode(bytes).trim(), 10);
            if (Number.isInteger(val))
                return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, val));
        } catch (_e) {}
        return DEFAULT_FONT_SIZE;
    }

    saveFontSize(size) {
        try {
            Gio.File.new_for_path(configDirPath()).make_directory_with_parents(null);
        } catch (_e) {}
        try {
            const file = Gio.File.new_for_path(fontSizePath());
            file.replace_contents(
                new TextEncoder().encode(String(size)),
                null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                null
            );
        } catch (_e) {}
    }
}
