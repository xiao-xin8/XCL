//! 顺序读大端 NBT 的最小只读解析器。没有 AST，边读边取，过长的内容按长度跳过。
//!
//! 存档列表（`saves.rs`）只关心 level.dat 的几个标量，实体（`entities.rs`）只关心
//! Entities 列表里的 id + 坐标。方块、生物群系这些大块内容整段跳过，不建 AST、
//! 不分配 —— 一个存档几十 MB，为了几行字去完整反序列化不值得。

pub(crate) const TAG_END: u8 = 0;
pub(crate) const TAG_BYTE: u8 = 1;
pub(crate) const TAG_SHORT: u8 = 2;
pub(crate) const TAG_INT: u8 = 3;
pub(crate) const TAG_LONG: u8 = 4;
pub(crate) const TAG_FLOAT: u8 = 5;
pub(crate) const TAG_DOUBLE: u8 = 6;
pub(crate) const TAG_BYTE_ARRAY: u8 = 7;
pub(crate) const TAG_STRING: u8 = 8;
pub(crate) const TAG_LIST: u8 = 9;
pub(crate) const TAG_COMPOUND: u8 = 10;
pub(crate) const TAG_INT_ARRAY: u8 = 11;
pub(crate) const TAG_LONG_ARRAY: u8 = 12;

pub(crate) type NbtResult<T> = Result<T, ()>;

/// 顺序读大端 NBT 的最小实现。没有 AST，边读边取，过长的内容按长度跳过。
pub(crate) struct Nbt<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Nbt<'a> {
    pub(crate) fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    pub(crate) fn take(&mut self, len: usize) -> NbtResult<&'a [u8]> {
        let end = self.pos.checked_add(len).ok_or(())?;
        if end > self.buf.len() {
            return Err(());
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    pub(crate) fn u8(&mut self) -> NbtResult<u8> {
        Ok(self.take(1)?[0])
    }

    pub(crate) fn i16(&mut self) -> NbtResult<i16> {
        Ok(i16::from_be_bytes(self.take(2)?.try_into().map_err(|_| ())?))
    }

    pub(crate) fn i32(&mut self) -> NbtResult<i32> {
        Ok(i32::from_be_bytes(self.take(4)?.try_into().map_err(|_| ())?))
    }

    pub(crate) fn i64(&mut self) -> NbtResult<i64> {
        Ok(i64::from_be_bytes(self.take(8)?.try_into().map_err(|_| ())?))
    }

    pub(crate) fn f32(&mut self) -> NbtResult<f32> {
        Ok(f32::from_be_bytes(self.take(4)?.try_into().map_err(|_| ())?))
    }

    pub(crate) fn f64(&mut self) -> NbtResult<f64> {
        Ok(f64::from_be_bytes(self.take(8)?.try_into().map_err(|_| ())?))
    }

    pub(crate) fn string(&mut self) -> NbtResult<String> {
        let len = self.i16()?;
        if len < 0 {
            return Err(());
        }
        Ok(decode_mutf8(self.take(len as usize)?))
    }

    pub(crate) fn skip_string(&mut self) -> NbtResult<()> {
        let len = self.i16()?;
        if len < 0 {
            return Err(());
        }
        self.take(len as usize).map(|_| ())
    }

    /// 整段跳过一个 tag 的 payload。数组和列表只按声明的长度前进，不读内容。
    pub(crate) fn skip_payload(&mut self, tag: u8) -> NbtResult<()> {
        match tag {
            TAG_BYTE => self.take(1).map(|_| ()),
            TAG_SHORT => self.take(2).map(|_| ()),
            TAG_INT | TAG_FLOAT => self.take(4).map(|_| ()),
            TAG_LONG | TAG_DOUBLE => self.take(8).map(|_| ()),
            TAG_BYTE_ARRAY => {
                let len = array_len(self.i32()?)?;
                self.take(len).map(|_| ())
            }
            TAG_STRING => self.skip_string(),
            TAG_LIST => {
                let element = self.u8()?;
                let len = self.i32()?;
                if len < 0 {
                    return Err(());
                }
                for _ in 0..len {
                    self.skip_payload(element)?;
                }
                Ok(())
            }
            TAG_COMPOUND => loop {
                let inner = self.u8()?;
                if inner == TAG_END {
                    return Ok(());
                }
                self.skip_string()?;
                self.skip_payload(inner)?;
            },
            TAG_INT_ARRAY => {
                let len = array_len(self.i32()?)?;
                self.take(len.checked_mul(4).ok_or(())?).map(|_| ())
            }
            TAG_LONG_ARRAY => {
                let len = array_len(self.i32()?)?;
                self.take(len.checked_mul(8).ok_or(())?).map(|_| ())
            }
            _ => Err(()),
        }
    }
}

fn array_len(len: i32) -> NbtResult<usize> {
    if len < 0 {
        return Err(());
    }
    Ok(len as usize)
}

/// Minecraft 的字符串是「修改过的 UTF-8」：`\0` 写成 `C0 80`，
/// 增补平面字符（emoji）按代理对分别编码，在标准 UTF-8 里属于非法序列。
/// 先按标准 UTF-8 解，失败再按 UTF-16 单元重组 —— 绝大多数走第一条路。
pub(crate) fn decode_mutf8(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let mut units = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        let (unit, step) = match byte {
            0x00..=0x7F => (byte as u16, 1),
            0xC0..=0xDF if index + 1 < bytes.len() => (
                (((byte as u16) & 0x1F) << 6) | (bytes[index + 1] as u16 & 0x3F),
                2,
            ),
            0xE0..=0xEF if index + 2 < bytes.len() => (
                (((byte as u16) & 0x0F) << 12)
                    | ((bytes[index + 1] as u16 & 0x3F) << 6)
                    | (bytes[index + 2] as u16 & 0x3F),
                3,
            ),
            _ => (0xFFFD, 1),
        };
        units.push(unit);
        index += step;
    }
    String::from_utf16_lossy(&units)
}
