//! The folder structure and the file names below the destination. This
//! module has no file access.

use std::path::{Path, PathBuf};

use serde::Deserialize;

const MS_PER_DAY: i64 = 86_400_000;

/// The folder structure below the destination.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Layout {
    /// `2024/2024-05-01`.
    YearDay,
    /// `2024/2024-05`.
    YearMonth,
    /// `2024-05-01`.
    Day,
    /// All files directly in the destination.
    Flat,
}

impl Layout {
    /// Returns the folder of a photo, relative to the destination.
    ///
    /// `date_ms` is a time in Unix milliseconds. The function uses its UTC
    /// date. A capture time is a camera wall-clock time as if it were UTC
    /// (see [`crate::capture::wall_clock_ms`]), so its UTC date is the date
    /// that the camera showed.
    pub fn folder(self, date_ms: i64) -> PathBuf {
        let (year, month, day) = civil_date(date_ms);
        match self {
            Self::YearDay => {
                Path::new(&format!("{year:04}")).join(format!("{year:04}-{month:02}-{day:02}"))
            }
            Self::YearMonth => {
                Path::new(&format!("{year:04}")).join(format!("{year:04}-{month:02}"))
            }
            Self::Day => PathBuf::from(format!("{year:04}-{month:02}-{day:02}")),
            Self::Flat => PathBuf::new(),
        }
    }
}

/// The year, month (1 to 12), and day (1 to 31) of a time in Unix
/// milliseconds, in UTC. This is the "civil from days" algorithm.
fn civil_date(ms: i64) -> (i64, i64, i64) {
    let days = ms.div_euclid(MS_PER_DAY) + 719_468;
    let era = days.div_euclid(146_097);
    let day_of_era = days.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    // The year starts in March here.
    let march_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * march_month + 2) / 5 + 1;
    let month = if march_month < 10 {
        march_month + 3
    } else {
        march_month - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// Returns the name for attempt `number`: the name itself for 1, and
/// `name-2.ext`, `name-3.ext`, ... for the next numbers.
pub fn numbered_name(name: &str, number: u32) -> String {
    if number <= 1 {
        return name.to_owned();
    }
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => format!("{stem}-{number}.{extension}"),
        _ => format!("{name}-{number}"),
    }
}

/// The key to compare two file names with no letter case.
pub fn name_key(name: &str) -> String {
    name.to_lowercase()
}

#[cfg(test)]
mod tests {
    use expose_raw::LocalDateTime;

    use super::*;
    use crate::capture::wall_clock_ms;

    fn ms(year: u16, month: u8, day: u8, hour: u8) -> i64 {
        wall_clock_ms(&LocalDateTime {
            year,
            month,
            day,
            hour,
            minute: 59,
            second: 59,
            nanosecond: None,
        })
        .unwrap()
    }

    #[test]
    fn folders_of_each_layout() {
        let date = ms(2024, 5, 1, 23);
        assert_eq!(
            Layout::YearDay.folder(date),
            PathBuf::from("2024/2024-05-01")
        );
        assert_eq!(
            Layout::YearMonth.folder(date),
            PathBuf::from("2024/2024-05")
        );
        assert_eq!(Layout::Day.folder(date), PathBuf::from("2024-05-01"));
        assert_eq!(Layout::Flat.folder(date), PathBuf::new());
    }

    #[test]
    fn civil_date_is_the_inverse_of_the_wall_clock() {
        for (year, month, day) in [
            (1970, 1, 1),
            (1969, 12, 31),
            (2000, 2, 29),
            (1900, 3, 1),
            (2023, 12, 31),
            (2024, 2, 29),
            (2100, 2, 28),
            (1, 1, 1),
        ] {
            for hour in [0, 23] {
                assert_eq!(
                    civil_date(ms(year, month, day, hour)),
                    (i64::from(year), i64::from(month), i64::from(day))
                );
            }
        }
    }

    #[test]
    fn numbers_go_before_the_extension() {
        assert_eq!(numbered_name("IMG_1.jpg", 1), "IMG_1.jpg");
        assert_eq!(numbered_name("IMG_1.jpg", 2), "IMG_1-2.jpg");
        assert_eq!(numbered_name("a.b.CR3", 3), "a.b-3.CR3");
        assert_eq!(numbered_name("plain", 2), "plain-2");
    }

    #[test]
    fn name_keys_ignore_letter_case() {
        assert_eq!(name_key("IMG_É.JPG"), name_key("img_é.jpg"));
        assert_ne!(name_key("a.jpg"), name_key("a.jpeg"));
    }
}
