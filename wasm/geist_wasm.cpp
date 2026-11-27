// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 thenetworkinglab
// Thin Embind wrapper around libgeist for the BOO Reader app.
//
// The module stays ignorant of the SPA's routes and of the library a book
// sits in. Every link it renders uses a neutral `geist:` URL, which the page
// rewrites or intercepts:
//
//   geist:topic/<id>[#<fragment>]   a topic of this book
//   geist:object/<id>               a stored image (img src); fetch it with
//                                   Book.resourcePng(id)
//   geist:book?<query>              another book; the query carries doc, level,
//                                   heading, spot, anchor, target
//   #<fragment>                     a place inside the topic being shown
//
// Every component is percent-encoded. Topic HTML is libgeist's documented
// fragment markup (see geist/doc/html-styling.md).

#include "geist/document.hpp"
#include "geist/version.hpp"

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <cstdio>
#include <memory>
#include <optional>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

using emscripten::val;

namespace {

std::string json_escape(const std::string& s) {
  std::string out;
  out.reserve(s.size() + 2);
  out += '"';
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof buf, "\\u%04x", c);
          out += buf;
        } else {
          out += static_cast<char>(c);
        }
    }
  }
  out += '"';
  return out;
}

std::string trim(const std::string& s) {
  const auto b = s.find_first_not_of(" \t\r\n");
  if (b == std::string::npos) return {};
  const auto e = s.find_last_not_of(" \t\r\n");
  return s.substr(b, e - b + 1);
}

std::string pct(const std::string& s) {
  static const char* hex = "0123456789ABCDEF";
  std::string out;
  for (unsigned char c : s) {
    if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
        (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' ||
        c == '~') {
      out += static_cast<char>(c);
    } else {
      out += '%';
      out += hex[c >> 4];
      out += hex[c & 15];
    }
  }
  return out;
}

std::string topic_url(const std::string& id, const std::string& fragment = {}) {
  std::string url = "geist:topic/" + pct(id);
  if (!fragment.empty()) url += "#" + pct(fragment);
  return url;
}

std::string object_url(const std::string& id) {
  return "geist:object/" + pct(id);
}

// Run f, turning a C++ exception into a thrown JS Error with its message.
template <typename F>
auto js_guard(F&& f) -> decltype(f()) {
  try {
    return f();
  } catch (const std::exception& e) {
    val::global("Error").new_(std::string(e.what())).throw_();
  }
  __builtin_unreachable();
}

struct Destination {
  std::string topic;
  std::string fragment;
  std::string resource;
};

class Book {
 public:
  explicit Book(const std::string& path)
      : doc_(js_guard([&] {
          return std::make_shared<geist::BooDocument>(
              geist::BooDocument::open(path));
        })) {}

  // Book properties, page metadata, TOC and stored resources as one JSON
  // object.
  std::string info() const {
    const auto& p = doc_->book_properties();
    const auto& m = doc_->metadata();
    std::string j = "{";
    auto field = [&](const char* k, const std::string& v) {
      j += json_escape(k) + ":" + json_escape(trim(v)) + ",";
    };
    field("title", p.title);
    field("shortTitle", p.short_title);
    field("documentNumber", p.document_number);
    field("language", p.language);
    field("version", p.version);
    field("buildVersion", p.build_version);
    field("date", p.date);
    field("copyright", p.copyright);
    field("security", p.security);
    j += "\"authors\":[";
    for (std::size_t i = 0; i < p.authors.size(); ++i) {
      if (i) j += ",";
      j += json_escape(trim(p.authors[i]));
    }
    j += "],";
    j += "\"fileSize\":" + std::to_string(m.file_size) + ",";
    j += "\"pageCount\":" + std::to_string(m.page_count) + ",";
    j += "\"toc\":[";
    bool first = true;
    for (const auto& t : outline()) {
      if (!first) j += ",";
      first = false;
      j += "{\"id\":" + json_escape(t.id) + ",\"title\":" +
           json_escape(trim(t.title)) + ",\"level\":" +
           std::to_string(t.level) + ",\"heading\":" +
           json_escape(t.heading) + (t.in_toc ? "" : ",\"hidden\":true") + "}";
    }
    j += "],\"resources\":[";
    first = true;
    for (const auto& r : doc_->resources()) {
      if (!first) j += ",";
      first = false;
      j += "{\"id\":" + json_escape(r.id) + ",\"format\":" +
           json_escape(r.stored_format) + ",\"kind\":" + json_escape(r.kind) +
           ",\"description\":" + json_escape(trim(r.description)) +
           ",\"size\":" + std::to_string(r.size) +
           ",\"width\":" + std::to_string(r.display_width) +
           ",\"height\":" + std::to_string(r.display_height) + "}";
    }
    j += "]}";
    return j;
  }

  // One topic as an HTML fragment, with links in the geist: URL space.
  std::string topicHtml(const std::string& topic_id) const {
    return js_guard([&] { return renderTopic(topic_id); });
  }

  std::string topicText(const std::string& topic_id) const {
    return js_guard([&] { return entry(topic_id).markdown(); });
  }

  std::string topicDiagnostic(const std::string& topic_id) const {
    return js_guard([&] {
      return std::string(
          geist::to_string(entry(topic_id).render_diagnostic().severity));
    });
  }

  val resourcePng(const std::string& id) const {
    return js_guard([&] {
      const auto bytes = doc_->read_resource_png(id);
      return val::global("Uint8Array")
          .new_(emscripten::typed_memory_view(bytes.size(), bytes.data()));
    });
  }

  // Advance the anchor map by up to n topics; true once it is complete.
  bool buildLinks(int n) const {
    return js_guard([&] { return step_links(n > 0 ? std::size_t(n) : 1); });
  }

  // Where a named destination of this book lives, as JSON
  // {"topic","fragment","resource"}, or "" when the book names no such
  // destination. A topic id also answers, as its own topic. Used to land a
  // cross-book link (HDR<anchor>, SPT<anchor>, FIG..., TBL...) in this book.
  std::string findAnchor(const std::string& id) const {
    return js_guard([&]() -> std::string {
      const auto& links = link_map();
      auto found = links.find(id);
      if (found != links.end()) {
        const auto& d = found->second;
        return "{\"topic\":" + json_escape(d.topic) + ",\"fragment\":" +
               json_escape(d.fragment) + ",\"resource\":" +
               json_escape(d.resource) + "}";
      }
      if (has_topic(id))
        return "{\"topic\":" + json_escape(id) +
               ",\"fragment\":\"\",\"resource\":\"\"}";
      return {};
    });
  }

 private:
  struct OutlineEntry {
    std::string id, title, heading;
    std::uint32_t level = 0;
    bool in_toc = false;
  };

  // Every topic of the book in reading order. A book's contents list often
  // stops above its deepest headings (80 of 145 books on the OS/2 CD hide
  // their :H3/:H4 topics), but those topics are real and are linked to, so
  // the outline lists them all: a listed topic keeps its contents level, and
  // an unlisted one nests under the nearest preceding topic whose heading
  // rank is higher.
  const std::vector<OutlineEntry>& outline() const {
    if (outline_built_) return outline_;
    outline_built_ = true;
    std::unordered_map<std::string, const geist::TocEntry*> toc;
    for (const auto& e : doc_->table_of_contents()) toc.emplace(e.id, &e);
    auto rank = [](const std::string& h) -> int {
      if (h.size() == 3 && h[0] == ':' && h[1] == 'H' && h[2] >= '0' && h[2] <= '9')
        return h[2] - '0';
      if (h == ":MSGNO") return 10;  // a message entry sits under its heading
      return -1;                     // front and back matter
    };
    struct Open { int rank; std::uint32_t level; };
    std::vector<Open> stack;
    for (const auto& t : doc_->topics()) {
      OutlineEntry o{t.id, t.title, t.heading_level, 0, false};
      const int r = rank(t.heading_level);
      if (auto f = toc.find(t.id); f != toc.end()) {
        o.in_toc = true;
        o.level = f->second->level;
        if (o.title.empty()) o.title = f->second->title;
      }
      while (!stack.empty() && (r < 0 || stack.back().rank >= r)) stack.pop_back();
      if (!o.in_toc) o.level = stack.empty() ? 0 : stack.back().level + 1;
      stack.push_back({r, o.level});
      topic_ids_.insert(t.id);
      outline_.push_back(std::move(o));
    }
    // Defensive: a contents entry the topic list lacks still gets listed.
    for (const auto& e : doc_->table_of_contents()) {
      if (topic_ids_.insert(e.id).second)
        outline_.push_back({e.id, e.title, e.heading_level, e.level, true});
    }
    return outline_;
  }

  bool has_topic(const std::string& id) const {
    outline();
    return topic_ids_.count(id) != 0;
  }

  // A topic's entry: the contents list's own, or one libgeist synthesizes
  // for a topic the list omits (kept, so its render cache survives).
  const geist::TocEntry& entry(const std::string& topic_id) const {
    if (const auto* e = doc_->find_toc_entry(topic_id)) return *e;
    if (!has_topic(topic_id)) throw std::runtime_error("no such topic: " + topic_id);
    auto f = synthesized_.find(topic_id);
    if (f == synthesized_.end())
      f = synthesized_.emplace(topic_id, doc_->topic_entry(topic_id)).first;
    return f->second;
  }

  std::string renderTopic(const std::string& topic_id) const {
    const auto* entry = &this->entry(topic_id);

    geist::HtmlRenderOptions o;
    o.resolve_topic = [](const std::string& id) -> std::optional<std::string> {
      return topic_url(id);
    };
    auto doc = doc_;
    o.resolve_resource =
        [doc](const std::string& id) -> std::optional<std::string> {
      for (const auto& r : doc->resources())
        if (r.id == id) return object_url(id);
      return std::nullopt;
    };
    // Anchors are resolved without building the book-wide map, which means
    // lowering every topic (seconds on a large book): this topic's own
    // targets first, then the map if it is complete, else a deferred
    // geist:anchor/<id> the page resolves with findAnchor() when clicked.
    std::unordered_map<std::string, Destination> own;
    add_targets(own, *entry);
    o.resolve_anchor = [this, topic_id, own = std::move(own)](
                           const std::string& id) -> std::optional<std::string> {
      const Destination* dest = nullptr;
      if (auto f = own.find(id); f != own.end()) {
        dest = &f->second;
      } else if (has_topic(id)) {
        return topic_url(id);
      } else if (links_done()) {
        auto f2 = links_.find(id);
        if (f2 == links_.end()) return std::nullopt;
        dest = &f2->second;
      } else {
        return "geist:anchor/" + pct(id);
      }
      const auto& d = *dest;
      if (!d.resource.empty()) {
        const std::string prefix = "resource:";
        return object_url(d.resource.rfind(prefix, 0) == 0
                              ? d.resource.substr(prefix.size())
                              : d.resource);
      }
      if (d.topic == topic_id) {
        if (d.fragment.empty()) return std::nullopt;
        return "#" + pct(d.fragment);
      }
      return topic_url(d.topic, d.fragment);
    };
    o.resolve_cross_book = [](const geist::HtmlCrossBookReference& r)
        -> std::optional<std::string> {
      std::string q = "geist:book?doc=" + pct(r.document_number);
      auto add = [&](const char* k, const std::string& v) {
        if (!v.empty()) q += std::string("&") + k + "=" + pct(v);
      };
      add("level", r.document_level);
      add("heading", r.heading_anchor);
      add("spot", r.spot_anchor);
      add("anchor", r.anchor);
      add("target", r.target);
      return q;
    };
    return entry->html_fragment(o);
  }

  static void add_targets(std::unordered_map<std::string, Destination>& map,
                          const geist::TocEntry& e) {
    for (const auto& t : e.link_targets()) {
      Destination d{e.id, t.fragment, t.resource};
      map.emplace(t.id, d);
      if (t.kind == geist::LinkTargetKind::figure) map.emplace("FIG" + t.id, d);
      if (t.kind == geist::LinkTargetKind::table) map.emplace("TBL" + t.id, d);
    }
  }

  bool links_done() const { return links_next_ >= outline().size(); }

  // Book-wide anchor map: every topic's link targets, as libgeist's own
  // readers build it. Built incrementally by buildLinks() so the worker can
  // interleave it with rendering; first topic wins on a duplicate id.
  const std::unordered_map<std::string, Destination>& link_map() const {
    while (!step_links(1u << 30)) {
    }
    return links_;
  }

  bool step_links(std::size_t n) const {
    const auto& all = outline();
    for (; n && links_next_ < all.size(); --n, ++links_next_) {
      try {
        add_targets(links_, entry(all[links_next_].id));
      } catch (const std::exception&) {
        // A topic that cannot be lowered names nothing.
      }
    }
    return links_done();
  }

  std::shared_ptr<geist::BooDocument> doc_;
  mutable std::vector<OutlineEntry> outline_;
  mutable std::unordered_set<std::string> topic_ids_;
  mutable bool outline_built_ = false;
  mutable std::unordered_map<std::string, geist::TocEntry> synthesized_;
  mutable std::unordered_map<std::string, Destination> links_;
  mutable std::size_t links_next_ = 0;
};

std::string libraryVersion() { return geist::library_version(); }

}  // namespace

EMSCRIPTEN_BINDINGS(geist_wasm) {
  emscripten::class_<Book>("Book")
      .constructor<std::string>()
      .function("info", &Book::info)
      .function("topicHtml", &Book::topicHtml)
      .function("topicText", &Book::topicText)
      .function("topicDiagnostic", &Book::topicDiagnostic)
      .function("resourcePng", &Book::resourcePng)
      .function("findAnchor", &Book::findAnchor)
      .function("buildLinks", &Book::buildLinks);
  emscripten::function("libraryVersion", &libraryVersion);
}
