//! Which extensions may connect to the native messaging host. Also compiled into build.rs, which refuses a
//! build with a malformed Chrome list.

/// The extension's gecko id (apps/extension/scripts/manifest.ts, test/shell-config.test.mjs fails on drift).
pub const FIREFOX_EXTENSION_ID: &str = "lutrel@lutrel.com";

/// A comma-separated list of Chrome extension ids; unset or empty allows none.
pub fn parse_chrome_ids(list: Option<&str>) -> Result<Vec<String>, String> {
    list.unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| {
            if is_chrome_id(id) {
                Ok(id.to_owned())
            } else {
                Err(format!(
                    "{id:?} is not a Chrome extension id (32 letters a-p)"
                ))
            }
        })
        .collect()
}

fn is_chrome_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "abcdefghijklmnopabcdefghijklmnop";

    #[test]
    fn an_unset_or_empty_list_allows_no_chrome_extension() {
        assert_eq!(parse_chrome_ids(None), Ok(vec![]));
        assert_eq!(parse_chrome_ids(Some(" , ")), Ok(vec![]));
    }

    #[test]
    fn reads_a_comma_separated_list_of_chrome_ids() {
        let other = "pppppppppppppppppppppppppppppppp";
        assert_eq!(
            parse_chrome_ids(Some(&format!(" {ID}, {other} "))),
            Ok(vec![ID.to_owned(), other.to_owned()])
        );
    }

    #[test]
    fn refuses_anything_but_32_letters_a_to_p() {
        for bad in [
            "abc",
            "abcdefghijklmnopabcdefghijklmnopa",
            "qbcdefghijklmnopabcdefghijklmnop",
            "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP",
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop/",
        ] {
            assert!(
                parse_chrome_ids(Some(&format!("{ID},{bad}"))).is_err(),
                "{bad}"
            );
        }
    }
}
