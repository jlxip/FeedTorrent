//! Build children before parents. Both hosts keep their original history and I/O policies.
use super::*;
use crate::dates::Dates;
use std::io::{self, Read};

type Links = BTreeMap<(u64, usize), Vec<u8>>;
enum Input<'a, R> {
    Inline(Option<u64>),
    Streaming {
        time: u64,
        links: &'a Links,
        open: &'a mut dyn FnMut(&SourceFile) -> io::Result<R>,
    },
}

impl<R> Input<'_, R> {
    fn time(&self) -> Option<u64> {
        match self {
            Self::Inline(time) => *time,
            Self::Streaming { time, .. } => Some(*time),
        }
    }

    fn streaming(&self) -> bool {
        matches!(self, Self::Streaming { .. })
    }

    fn open(&mut self, file: &SourceFile) -> io::Result<R> {
        match self {
            Self::Streaming { open, .. } => open(file),
            Self::Inline(_) => Err(io::Error::other(NEEDS_HOST)),
        }
    }
}

impl Draft {
    /// Host-provided readers keep payloads and local paths out of metainfo and RAM.
    pub fn build_streaming<F, R>(
        &self,
        key: &MutableKey,
        previous: &BTreeMap<u64, Previous>,
        previous_root: Option<[u8; 20]>,
        time: u64,
        links: &BTreeMap<(u64, usize), Vec<u8>>,
        mut open: F,
    ) -> Result<StreamPublication>
    where
        F: FnMut(&SourceFile) -> io::Result<R>,
        R: Read,
    {
        self.validate()?;
        Dates::new(None, time)?;
        self.construct(
            key,
            previous,
            previous_root,
            Input::Streaming {
                time,
                links,
                open: &mut open,
            },
        )
    }

    pub fn build(
        &self,
        key: &MutableKey,
        previous: &BTreeMap<u64, Previous>,
        prepared_at: u64,
    ) -> Result<Publication> {
        self.build_with_previous_root(key, previous, None, prepared_at)
    }

    /// Build a real publication with one host-supplied, durable operation time.
    pub fn build_with_previous_root(
        &self,
        key: &MutableKey,
        previous: &BTreeMap<u64, Previous>,
        previous_root: Option<[u8; 20]>,
        prepared_at: u64,
    ) -> Result<Publication> {
        Dates::new(None, prepared_at)?;
        self.validate()?;
        self.construct(
            key,
            previous,
            previous_root,
            Input::<io::Empty>::Inline(Some(prepared_at)),
        )?
        .into_inline()
    }

    /// Virtual comparison only. Never assigns publication dates to a draft.
    pub fn preview(
        &self,
        key: &MutableKey,
        previous: &BTreeMap<u64, Previous>,
    ) -> Result<Publication> {
        self.validate()?;
        self.construct(key, previous, None, Input::<io::Empty>::Inline(None))?
            .into_inline()
    }

    fn construct<'a, R: Read>(
        &'a self,
        key: &'a MutableKey,
        previous: &'a BTreeMap<u64, Previous>,
        previous_root: Option<[u8; 20]>,
        input: Input<'a, R>,
    ) -> Result<StreamPublication> {
        let pages: BTreeMap<_, _> = self.pages.iter().map(|p| (p.id, p)).collect();
        let mut builder = Builder {
            root: self.root,
            key,
            previous,
            previous_root,
            input,
            pages,
            buffer: Vec::new(),
            built: BTreeMap::new(),
            catalogs: Vec::new(),
        };
        let meta = builder.page(self.root)?;
        Ok(StreamPublication {
            root: Feed::from_metainfo(&meta).map_err(err)?.infohash(),
            pages: builder.built,
            catalogs: builder.catalogs,
        })
    }
}

impl StreamPublication {
    fn into_inline(self) -> Result<Publication> {
        let mut catalogs = Vec::with_capacity(self.catalogs.len());
        for catalog in self.catalogs {
            let mut files = Vec::with_capacity(catalog.files.len());
            for file in catalog.files {
                let StreamData::Bytes(data) = file.data else {
                    return Err(err(NEEDS_HOST));
                };
                files.push(Payload {
                    path: file.path,
                    data,
                });
            }
            catalogs.push(BuiltCatalog {
                page: catalog.page,
                fingerprint: self.pages[&catalog.page].fingerprint.clone(),
                metainfo: catalog.metainfo,
                files,
            });
        }
        Ok(Publication {
            root: self.root,
            catalogs,
            pages: self.pages,
        })
    }
}

struct Builder<'a, R> {
    root: u64,
    key: &'a MutableKey,
    pages: BTreeMap<u64, &'a Page>,
    previous: &'a BTreeMap<u64, Previous>,
    previous_root: Option<[u8; 20]>,
    input: Input<'a, R>,
    buffer: Vec<u8>,
    built: BTreeMap<u64, Previous>,
    catalogs: Vec<StreamCatalog>,
}

enum PageRevision<'a> {
    Reuse(&'a Previous),
    Build(String),
}

impl<'a, R: Read> Builder<'a, R> {
    fn page(&mut self, id: u64) -> Result<Vec<u8>> {
        let page = self.pages[&id];
        let mut files = self.payloads(page)?;
        let fingerprint = match self.revision(page, &files)? {
            PageRevision::Reuse(old) => {
                self.built.insert(id, old.clone());
                return Ok(old.metainfo.clone());
            }
            PageRevision::Build(fingerprint) => fingerprint,
        };

        let dates = self
            .input
            .time()
            .map(|time| self.dates(id, time))
            .transpose()?;
        if let Some(dates) = dates {
            files.push(StreamPayload::dates(dates)?);
        }
        let metainfo = self.metainfo(page, &files, dates)?;
        self.built.insert(
            id,
            Previous {
                fingerprint,
                metainfo: metainfo.clone(),
                dates,
            },
        );
        self.catalogs.push(StreamCatalog {
            page: id,
            metainfo: metainfo.clone(),
            files,
        });
        Ok(metainfo)
    }

    fn payloads(&mut self, page: &Page) -> Result<Vec<StreamPayload>> {
        let mut files = Vec::new();
        if !page.body.is_empty() {
            files.push(StreamPayload {
                path: vec!["metadata".into(), "body.md".into()],
                data: StreamData::Bytes(page.body.as_bytes().to_vec()),
            });
        }
        let mut names = BTreeSet::new();
        for (index, entry) in page.entries.iter().enumerate() {
            let (base, data) = match entry {
                Entry::Page { page } => (
                    format!("{}.torrent", self.pages[page].title),
                    self.page(*page)?,
                ),
                Entry::StoredTorrent { .. } => {
                    return Err(err("Load torrent metadata before building"))
                }
                Entry::Torrent { name, data, .. } => (name.clone(), data.clone()),
                Entry::Files {
                    name,
                    files: selected,
                    linked,
                    copy,
                } => {
                    let Input::Streaming { links, .. } = &self.input else {
                        return Err(err(NEEDS_HOST));
                    };
                    if !linked {
                        for file in selected {
                            if file.path.first().is_some_and(|p| p == "metadata")
                                || !names.insert(file.path.clone())
                            {
                                return Err(err("Duplicate or reserved payload path"));
                            }
                            files.push(StreamPayload {
                                path: file.path.clone(),
                                data: StreamData::File {
                                    file: file.clone(),
                                    copy: *copy,
                                },
                            });
                        }
                        continue;
                    }
                    let bytes = links
                        .get(&(page.id, index))
                        .ok_or_else(|| err("Linked torrent not prepared"))?;
                    (format!("{name}.torrent"), bytes.clone())
                }
            };
            let mut name = base.clone();
            let mut suffix = index + 1;
            while name == "metadata" || !names.insert(vec![name.clone()]) {
                name = format!("{suffix}-{base}");
                suffix += 1;
            }
            files.push(StreamPayload {
                path: vec![name],
                data: StreamData::Bytes(data),
            });
        }
        if files.is_empty() || !self.input.streaming() && files.iter().all(|f| f.length() == 0) {
            return Err(err(format!(
                "Page '{}' has no downloadable content",
                page.title
            )));
        }
        Ok(files)
    }

    fn revision(&mut self, page: &Page, files: &[StreamPayload]) -> Result<PageRevision<'a>> {
        let root = (page.id == self.root).then_some(self.key);
        let streaming = self.input.streaming();
        let inline = || fingerprint::inline(page, root, files);
        let mut published = || {
            fingerprint::published(&page.title, root, files, &mut self.buffer, |file| {
                self.input.open(file)
            })
        };
        let current = if streaming { published()? } else { inline()? };
        let Some(old) = self.previous.get(&page.id) else {
            return Ok(PageRevision::Build(current));
        };
        let same = old.fingerprint == current;
        if !same {
            // Changing builders does not invalidate pages both can represent.
            if page
                .entries
                .iter()
                .any(|e| matches!(e, Entry::Files { .. }))
            {
                return Ok(PageRevision::Build(current));
            }
            let other = if streaming { inline()? } else { published()? };
            if old.fingerprint != other && !fingerprint::matches_relocated(page, root, old, files) {
                return Ok(PageRevision::Build(current));
            }
        }
        // Only a direct match from the streaming builder skips decoding.
        if !streaming || !same {
            Feed::from_metainfo(&old.metainfo).map_err(err)?;
        }
        Ok(PageRevision::Reuse(old))
    }

    fn dates(&self, id: u64, time: u64) -> Result<Dates> {
        let root = self.previous_root.filter(|_| id == self.root);
        let cached = self.previous.get(&id);
        let prior = if let Some(root) = root {
            let original = self
                .previous
                .values()
                .find(|p| Feed::from_metainfo(&p.metainfo).is_ok_and(|f| f.infohash() == root));
            // The streaming host also uses a cached page when the root isn't available.
            if self.input.streaming() {
                original.or(cached)
            } else {
                original
            }
        } else {
            cached
        };
        let created = if prior.is_some() || root.is_some() {
            prior.and_then(|p| p.dates?.created_at)
        } else {
            Some(time)
        };
        Dates::new(created, time)
    }

    fn previous_link(&self, id: u64) -> Result<Option<TorrentLink>> {
        if id == self.root && self.input.streaming() {
            return Ok(self.previous_root.map(TorrentLink::new));
        }
        let cached = self
            .previous
            .get(&id)
            .map(|p| Feed::from_metainfo(&p.metainfo).map(|f| TorrentLink::new(f.infohash())))
            .transpose()
            .map_err(err)?;
        Ok(if id == self.root {
            self.previous_root.map(TorrentLink::new).or(cached)
        } else {
            cached
        })
    }

    fn metainfo(
        &mut self,
        page: &Page,
        files: &[StreamPayload],
        dates: Option<Dates>,
    ) -> Result<Vec<u8>> {
        let mut feed = FeedBuilder::new(&page.title);
        if let Some(d) = dates {
            feed.outer.insert(
                Cow::Borrowed(b"creation date"),
                OuterValue::Integer(d.updated_at as i64),
            );
        }
        if page.id == self.root {
            feed.fields.source = Some(self.key.clone());
        }
        feed.fields.previous = self.previous_link(page.id)?;
        if self.input.streaming() {
            let total = files.iter().try_fold(0u64, |sum, file| {
                sum.checked_add(file.length())
                    .ok_or_else(|| err("Total length overflow"))
            })?;
            while total.div_ceil(u64::from(feed.piece_length)) > 100_000
                && feed.piece_length < 128 * 1024 * 1024
            {
                feed.piece_length *= 2;
            }
        }
        feed.entries = files
            .iter()
            .map(|f| BuildEntry::file(f.path.clone(), f.length()))
            .collect();
        Ok(feed
            .build(|i| -> io::Result<Box<dyn Read + '_>> {
                match &files[i].data {
                    StreamData::Bytes(bytes) => Ok(Box::new(Cursor::new(bytes))),
                    StreamData::File { file, .. } => Ok(Box::new(self.input.open(file)?)),
                }
            })
            .map_err(err)?
            .metainfo)
    }
}
