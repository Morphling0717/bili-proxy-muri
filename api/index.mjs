import crypto from 'crypto';

// WBI 签名重排表
const MIXIN_KEY_ENC_TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];

function getMixinKey(imgKey, subKey) {
  const raw = imgKey + subKey;
  return MIXIN_KEY_ENC_TAB.map(i => raw[i]).join('').slice(0, 32);
}

function encWbi(params, imgKey, subKey) {
  const mixinKey = getMixinKey(imgKey, subKey);
  const wts = Math.round(Date.now() / 1000);
  const p = { ...params, wts };
  const query = Object.keys(p).sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(p[k])}`)
    .join('&');
  const wrid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wrid}`;
}

// 判断直播回放(标题含"直播回放"或时长≥60分钟)
function isLiveReplay(v) {
  if (v.title && v.title.includes('直播回放')) return true;
  if (typeof v.length === 'string') {
    const parts = v.length.split(':');
    let minutes = 0;
    if (parts.length === 3) minutes = parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
    else if (parts.length === 2) minutes = parseInt(parts[0], 10);
    if (minutes >= 60) return true;
  }
  return false;
}

export default async function handler(req, res) {
  // 1. 设置跨域头
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  // Vercel 缓存策略
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=60');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  try {
    const fullCookie = process.env.BI_COOKIE;
    const TARGET_UID = "7813153";

    if (!fullCookie) {
      throw new Error("环境变量 BI_COOKIE 未配置");
    }

    // 公用 Headers
    const commonHeaders = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Referer": `https://space.bilibili.com/${TARGET_UID}/video`,
      "Origin": "https://space.bilibili.com",
      "Cookie": fullCookie
    };

    // 2. 准备 API URL
    // 接口 B: 用户名片
    const cardUrl = `https://api.bilibili.com/x/web-interface/card?mid=${TARGET_UID}&photo=true`;
    // 接口 C: 直播状态专用接口
    const liveStatusUrl = `https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids?uids[]=${TARGET_UID}`;
    // 接口 D: WBI 钥匙(nav)
    const navUrl = `https://api.bilibili.com/x/web-interface/nav`;

    // 3. 先并发请求 card / live / nav
    const [cardRes, liveRes, navRes] = await Promise.all([
      fetch(cardUrl, { headers: commonHeaders }),
      fetch(liveStatusUrl, { headers: commonHeaders }),
      fetch(navUrl, { headers: commonHeaders })
    ]);

    const cardData = await cardRes.json();
    const liveDataRaw = await liveRes.json();
    const navData = await navRes.json();

    if (cardData.code !== 0) throw new Error(`用户卡片API错误: ${cardData.message}`);

    // 4. 用 nav 返回的 WBI 钥匙签名,请求投稿视频列表
    let videos = [];
    if (navData?.data?.wbi_img) {
      const imgKey = navData.data.wbi_img.img_url.split('/').pop().split('.')[0];
      const subKey = navData.data.wbi_img.sub_url.split('/').pop().split('.')[0];
      const q = encWbi({
        mid: TARGET_UID, ps: 30, pn: 1, tid: 0, order: 'pubdate',
        dm_img_list: '[]', dm_img_str: 'V2ViR0wgMS4w', dm_cover_img_str: 'QU5HTEU', platform: 'web'
      }, imgKey, subKey);
      const arcUrl = `https://api.bilibili.com/x/space/wbi/arc/search?${q}`;
      const arcRes = await fetch(arcUrl, { headers: commonHeaders });
      const arcData = await arcRes.json();

      if (arcData.code !== 0) throw new Error(`投稿列表API错误: ${arcData.message} (code ${arcData.code})`);

      const vlist = arcData?.data?.list?.vlist || [];
      videos = vlist
        .filter(v => !isLiveReplay(v))   // 过滤直播回放
        .map(v => ({
          title: v.title,
          desc: v.description,
          pic: v.pic?.startsWith('//') ? 'https:' + v.pic : v.pic,
          bvid: v.bvid,
          url: `https://www.bilibili.com/video/${v.bvid}`,
          created: v.created,
          length: v.length,
          play: v.play,
          comment: v.comment,
          date: new Date(v.created * 1000).toLocaleDateString('zh-CN')
        }));
    }

    // 5. 解析用户信息
    const cardInfo = cardData.data?.card || {};
    const targetLiveInfo = liveDataRaw.data?.[TARGET_UID] || {};

    const userInfo = {
      name: cardInfo.name,
      face: cardInfo.face,
      fans: cardInfo.fans,
      attention: cardInfo.attention,
      is_live: targetLiveInfo.live_status === 1,
      live_title: targetLiveInfo.title || "",
      live_url: targetLiveInfo.room_id ? `https://live.bilibili.com/${targetLiveInfo.room_id}` : "",
      live_cover: targetLiveInfo.cover_from_user || targetLiveInfo.keyframe || "",
      live_area: targetLiveInfo.area_v2_name || targetLiveInfo.area_name || "",
      live_area_parent: targetLiveInfo.area_v2_parent_name || targetLiveInfo.parent_name || ""
    };

    // 6. 返回合并后的数据
    res.status(200).json({
      success: true,
      uid: TARGET_UID,
      user: userInfo,
      video_count: videos.length,
      videos: videos
    });

  } catch (error) {
    console.error("API Error:", error);
    res.status(500).json({
      success: false,
      error: error.message || "服务器内部错误"
    });
  }
}
