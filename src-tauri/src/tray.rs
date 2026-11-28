//! The tray icon (menu bar on macOS): tabs with their state and quick actions.
//! Clicks go back to the UI through the `brisa://tray` event with the item's id.

use crate::error::{AppError, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Deserialize;
use tauri::{
    image::Image,
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

const TRAY_ID: &str = "brisa";

/// A menu entry; an empty id is a separator.
#[derive(Deserialize, Debug, PartialEq)]
pub struct Item {
    id: String,
    label: String,
}

impl Item {
    fn is_separator(&self) -> bool {
        self.id.is_empty()
    }
}

/// The macOS glyph drawn by the UI arrives as base64 PNG; anything that does not decode is ignored.
fn decode_icon(icon: Option<String>) -> Option<Vec<u8>> {
    icon.and_then(|b| B64.decode(b).ok()).filter(|b| !b.is_empty())
}

#[tauri::command]
pub fn tray_set(
    app: AppHandle,
    icon: Option<String>,
    title: String,
    tooltip: String,
    items: Vec<Item>,
) -> Result<()> {
    let mut mb = MenuBuilder::new(&app);
    for it in &items {
        mb = if it.is_separator() {
            mb.separator()
        } else {
            mb.item(&MenuItemBuilder::with_id(it.id.clone(), &it.label).build(&app)?)
        };
    }
    let menu = mb.build()?;

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_menu(Some(menu))?;
        tray.set_tooltip(Some(&tooltip))?;
        #[cfg(target_os = "macos")]
        tray.set_title(Some(&title))?;
        return Ok(());
    }

    // macOS: the UI's glyph as a template image (follows the theme); elsewhere the app icon.
    let mac_icon = if cfg!(target_os = "macos") {
        decode_icon(icon).and_then(|bytes| Image::from_bytes(&bytes).ok())
    } else {
        None
    };
    let b = TrayIconBuilder::with_id(TRAY_ID);
    let b = match mac_icon {
        Some(img) => b.icon(img).icon_as_template(true),
        None => b.icon(
            app.default_window_icon()
                .ok_or(AppError::Failed("no app icon".into()))?
                .clone(),
        ),
    };
    let mut b = b
        .tooltip(&tooltip)
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, e| {
            let _ = app.emit("brisa://tray", e.id().0.clone());
        })
        .on_tray_icon_event(|tray, e| {
            // Windows and Linux: a left click shows the window (the menu is on the right button).
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = e
            {
                if let Some(w) = tray.app_handle().get_webview_window("main") {
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
        });
    if cfg!(target_os = "macos") {
        b = b.title(&title);
    }
    b.build(&app)?;
    Ok(())
}

#[tauri::command]
pub fn tray_remove(app: AppHandle) -> Result<()> {
    let _ = app.remove_tray_by_id(TRAY_ID);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_items_and_separators() {
        let items: Vec<Item> =
            serde_json::from_str(r#"[{"id":"i0","label":"Brisa"},{"id":"","label":""}]"#).unwrap();
        assert!(!items[0].is_separator());
        assert!(items[1].is_separator());
    }

    #[test]
    fn decodes_only_valid_icons() {
        assert_eq!(decode_icon(Some("YQ==".into())), Some(b"a".to_vec()));
        assert_eq!(decode_icon(Some("%%%".into())), None);
        assert_eq!(decode_icon(Some(String::new())), None);
        assert_eq!(decode_icon(None), None);
    }
}
